import { ProtocolError, Reader, Writer } from "./bytes.js";
import { Calls } from "./calls.js";

export type FieldType =
  | "bool"
  | "u8"
  | "u16"
  | "u32"
  | "i8"
  | "i16"
  | "i32"
  | "f32"
  | "f64"
  | "angle"
  | "quat"
  | "string"
  | "bytes"
  | "json";

/**
 * A `quat` field's value: a rotation as a unit quaternion, which three.js's
 * `quaternion.copy(value)` takes as is. It's frozen; set the field to change it.
 */
export interface Quat {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly w: number;
}

declare const jsonValue: unique symbol;

/** A `json` field with an initial value, as `json(initial)` returns it. */
interface JsonWithInitial {
  readonly type: "json";
  readonly initial: unknown;
}

/**
 * A `json` field whose values have type `T`, as `json<T>()` declares it. Without an initial value
 * it's the string "json" at runtime, so a kind declared with it has the same schema hash as one
 * declared with "json".
 */
export type Json<T> = ("json" | JsonWithInitial) & { readonly [jsonValue]: T };

/** A `string` field of at most `max` characters, as `string(max)` declares it. */
export interface BoundedString {
  readonly type: "string";
  readonly max: number;
}

/** What entity() takes for a field: a type, a json field from json(), or a string from string(). */
export type FieldDeclaration = FieldType | Json<any> | BoundedString;

/**
 * Declares a `string` field of at most `max` characters, counted as `value.length` counts them,
 * the way `<input maxlength>` does. A longer value is refused like any value over its field's
 * limit, and the MAX_STRING_FIELD bytes of UTF-8 every string field has still apply. The bound is
 * part of the schema hash.
 */
export function string(max: number): BoundedString {
  if (!Number.isInteger(max) || max < 1 || max > MAX_STRING_FIELD) throw new RangeError(`string(${max}): the most characters must be a whole number from 1 to ${MAX_STRING_FIELD}`);
  return Object.freeze({ type: "string", max });
}

/**
 * Declares a `json` field holding values of type `T`. With an initial value, such as
 * `json<string[]>([])`, every new record starts with its own copy of it and the field is typed
 * `T`; the value must be JSON of at most MAX_JSON_FIELD bytes, and is part of the schema hash.
 * Without one, or with null, the field starts as null and is typed `T | null`. The type isn't
 * checked at runtime.
 */
export function json<T>(initial: T): Json<T>;
export function json<T = unknown>(): Json<T | null>;
export function json(initial?: unknown): Json<unknown> {
  if (initial === undefined || initial === null) return "json" as Json<unknown>;
  return Object.freeze({ type: "json", initial }) as unknown as Json<unknown>;
}

type FieldValue<T extends FieldDeclaration> =
  T extends Json<infer V>
    ? V
    : T extends "bool"
      ? boolean
      : T extends "string" | BoundedString
        ? string
        : T extends "bytes"
          ? Uint8Array
          : T extends "json"
            ? unknown
            : T extends "quat"
              ? Quat
              : number;

export type Fields = Record<string, FieldDeclaration>;
export type Values<F extends Fields> = { -readonly [K in keyof F]: FieldValue<F[K]> };

export interface Field {
  name: string;
  type: FieldType;
  /** Whether the entity's owner may write the field from the client. */
  writable: boolean;
  /**
   * Whether only the connections with access to the entity are sent the field, its owner's and
   * those sharing an audience key with it; the rest hold its default.
   */
  restricted: boolean;
  /** A json field's initial value as JSON text, when it has one other than null. */
  initial?: string;
  /** A string field's most characters, from string(max), when it has a bound. */
  max?: number;
}

export interface Kind<F extends Fields = Fields, W extends keyof F & string = any, N extends string = any> {
  readonly name: string;
  readonly fields: readonly Field[];
  readonly fieldIndex: ReadonlyMap<string, number>;
  /** Whether the kind has restricted fields. */
  readonly restricted: boolean;
  /** Whether the kind's entities are room state that no connection is ever sent, and that no player can own. */
  readonly hidden: boolean;
  /** The rules a native room enforces on the kind's entities, as declared, when it declares any. */
  readonly rules?: RuleOptions<any>;
  /** The name of the `string` field that names each of the kind's entities, when it declares one. */
  readonly key?: string;
  /** What happens to an entity when its owner's presence ends, when the kind declares it; `room` otherwise. */
  readonly onOwnerLeave?: OnOwnerLeave;
  /** Phantom type carriers; never set at runtime. */
  readonly _values?: Values<F>;
  readonly _writable?: W;
  readonly _name?: N;
}

/** The field values of a kind, as plain properties. */
export type ValuesOf<K extends Kind<any>> = NonNullable<K["_values"]>;

/** The names of a kind's writable fields. */
export type WritableOf<K extends Kind<any>> = NonNullable<K["_writable"]> & keyof ValuesOf<K> & string;

/** An entity as rooms and steppers see it: its kind's fields plus its ID and kind. */
export type Entity<K extends Kind<any> = Kind> = ValuesOf<K> & { readonly id: number; readonly kind: K };

/** The largest `bytes` field, so a whole field fits in one message. */
export const MAX_BYTES_FIELD = 48 * 1024;
/** The largest `string` field, in UTF-8 bytes. */
export const MAX_STRING_FIELD = 16 * 1024;
/** The largest `json` field, serialized as UTF-8. */
export const MAX_JSON_FIELD = 16 * 1024;
/** The largest entity, encoded with every field, so it enters a view within one state update part. */
export const MAX_ENTITY = 60 * 1024 - 64;

const FIELD_TYPES = new Set<FieldType>(["bool", "u8", "u16", "u32", "i8", "i16", "i32", "f32", "f64", "angle", "quat", "string", "bytes", "json"]);
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// Entity objects carry these as properties of their own.
const RESERVED_FIELDS = ["id", "kind", "patch"] as const;
const RESERVED = new Set<string>(RESERVED_FIELDS);
const RESERVED_NAMES = `${RESERVED_FIELDS.slice(0, -1).map((n) => `"${n}"`).join(", ")} and "${RESERVED_FIELDS.at(-1)}"`;

/** Fields with each reserved name's type replaced by an error message, so `entity()` rejects it at compile time. */
export type Unreserved<F> = { [K in keyof F]: K extends (typeof RESERVED_FIELDS)[number] ? `"${K & string}" is a reserved field name; rename it` : F[K] };

/** A kind's rules as entity() takes them; only native rooms read them, through kindRules. */
export interface RuleOptions<F extends Fields> {
  /**
   * Who creates the kind's entities: `self` one per player when their presence starts, `anyone`
   * or the `leader` with the `spawn` call, or only the `room` (the default).
   */
  spawn?: "self" | "anyone" | "leader" | "room";
  /** For `anyone` and `leader`, the most entities of the kind in a room, at most 4096. */
  max?: number;
  ownership?: { mode?: "fixed" | "free" | "unowned" };
  /** 2 or 3 numeric fields, which `limits.speed` limits. */
  position?: readonly (keyof F & string)[];
  /** `speed` in units a second over `position`, `bytes` of the entity encoded, and a `[min, max]` per numeric field. */
  limits?: { speed?: number; bytes?: number } & { [K in Exclude<keyof F & string, "speed" | "bytes">]?: readonly [number, number] };
}

const RULE_KEYS = ["spawn", "max", "ownership", "position", "limits"] as const;

/**
 * What happens to an entity when its owner's presence ends: `room` gives it to the room,
 * `leader` to a native room's leader, or the room without one, and `delete` deletes it.
 */
export type OnOwnerLeave = "room" | "leader" | "delete";
const ON_OWNER_LEAVE: readonly OnOwnerLeave[] = ["room", "leader", "delete"];

/**
 * Declares an entity kind; the same declaration is imported by the room and its clients.
 * `writable` lists the fields an entity's owner may write from the client. `restricted` lists
 * fields only the connections with access to the entity are sent: its owner's, and those that
 * share an audience key with it (`audiences` on defineRoom). Every other connection holds their
 * defaults, and one that loses access is sent them. With
 * `hidden`, the kind's entities are saved and restored with room state like any other, but the
 * room never sends them to a connection, whatever its interest says, and no player can own one.
 * The rules, `spawn`, `max`, `ownership`, `position` and `limits`, are for native rooms,
 * which check them with kindRules; they aren't in the schema hash. `key` names a `string` field
 * that is set when an entity is created and never changes, and that no two live entities of the
 * kind share, so rooms and clients can look entities up by it; it isn't in the schema hash either,
 * and native rooms don't check it. `onOwnerLeave` says what happens to an entity when its
 * owner's presence ends, in every room, after onPlayerLeave; it isn't in the schema hash.
 */
export function entity<F extends Fields, W extends keyof F & string = never, const N extends string = string>(
  name: N,
  fields: Unreserved<F>,
  opts?: {
    writable?: readonly W[];
    restricted?: readonly (keyof F & string)[];
    /** @deprecated `restricted`'s old name, which means the same. */
    ownerOnly?: readonly (keyof F & string)[];
    hidden?: boolean;
    key?: StringField<F>;
    onOwnerLeave?: OnOwnerLeave;
  } & RuleOptions<F>,
): Kind<F, W, N> {
  if (!NAME.test(name)) throw new Error(`invalid entity kind name ${JSON.stringify(name)}`);
  if (name.startsWith("irt_")) throw new Error(`${name}: kind names starting with irt_ are reserved for the IRT SDK's own kinds`);
  if (opts?.ownerOnly !== undefined && opts.restricted !== undefined) {
    throw new Error(`${name} gives both restricted and ownerOnly, its old name; give only restricted`);
  }
  const restricted = opts?.restricted ?? opts?.ownerOnly ?? [];
  const hidden = opts?.hidden ?? false;
  if (hidden && (opts?.writable?.length ?? 0) + restricted.length > 0) {
    throw new Error(`${name} is hidden, so it can't have writable or restricted fields: no connection is sent its entities, so none can own one or have access to one`);
  }
  let kind: Kind<F, W, N> = declare(name, fields as F, opts?.writable ?? [], restricted, hidden);
  const key = opts?.key;
  if (key !== undefined) {
    const f = kind.fields.find((f) => f.name === key);
    if (!f) throw new Error(`${name}'s key is ${JSON.stringify(key)}, but it has no such field`);
    if (f.type !== "string") throw new Error(`${name}.${key} is its key, so it must be a string field, not ${f.type}`);
    if (f.writable || f.restricted) {
      throw new Error(`${name}.${key} is its key, which only the room sets and every connection that sees the entity holds, so it can't be ${f.writable ? "writable" : "restricted"}`);
    }
    kind = { ...kind, key };
  }
  const onOwnerLeave = opts?.onOwnerLeave;
  if (onOwnerLeave !== undefined) {
    if (!ON_OWNER_LEAVE.includes(onOwnerLeave)) throw new Error(`${name}'s onOwnerLeave is ${JSON.stringify(onOwnerLeave)}; it must be ${ON_OWNER_LEAVE.map((v) => `"${v}"`).join(", ")}`);
    if (hidden) throw new Error(`${name} is hidden, so it can't have onOwnerLeave: no player can own its entities`);
    kind = { ...kind, onOwnerLeave };
  }
  if (!opts || !RULE_KEYS.some((k) => opts[k] !== undefined)) return kind;
  const rules: Record<string, unknown> = {};
  for (const k of RULE_KEYS) if (opts[k] !== undefined) rules[k] = opts[k];
  return { ...kind, rules };
}

/** The names of a kind's `string` fields, which `key` may name. */
export type StringField<F extends Fields> = { [N in keyof F]: F[N] extends "string" | BoundedString ? N : never }[keyof F] & string;

function declare<F extends Fields, W extends keyof F & string, N extends string>(
  name: N,
  fields: F,
  writableFields: readonly W[],
  restrictedFields: readonly string[],
  hidden: boolean,
): Kind<F, W, N> {
  const writable = new Set<string>(writableFields);
  const restricted = new Set<string>(restrictedFields);
  const list: Field[] = [];
  for (const [field, decl] of Object.entries(fields)) {
    if (!NAME.test(field)) throw new Error(`invalid field name ${JSON.stringify(field)} in ${name}`);
    if (RESERVED.has(field)) throw new Error(`${name}.${field}: ${RESERVED_NAMES} are reserved field names`);
    const f: Field = { name: field, type: decl as FieldType, writable: writable.delete(field), restricted: restricted.delete(field) };
    if (typeof decl === "object" && decl !== null && (decl as JsonWithInitial).type === "json") {
      f.type = "json";
      const raw = (decl as JsonWithInitial).initial;
      const initial = JSON.stringify(coerce("json", raw, `${name}.${field}'s initial value`));
      // json() takes null as no initial value, so null here came from a value JSON can't hold.
      if (initial === "null") throw new TypeError(`${name}.${field}'s initial value ${String(raw)} is null as JSON; leave it out for a field that starts as null`);
      f.initial = initial;
    } else if (typeof decl === "object" && decl !== null && (decl as BoundedString).type === "string") {
      f.type = "string";
      f.max = string((decl as BoundedString).max).max;
    } else if (!FIELD_TYPES.has(f.type)) throw new Error(`unknown field type ${JSON.stringify(decl)} for ${name}.${field}`);
    list.push(f);
  }
  if (list.length > 255) throw new Error(`${name} has more than 255 fields`);
  if (writable.size > 0) throw new Error(`${name} lists ${[...writable].join(", ")} as writable but has no such field`);
  if (restricted.size > 0) throw new Error(`${name} lists ${[...restricted].join(", ")} as restricted but has no such field`);
  if (list.some((f) => f.initial !== undefined)) {
    const n = encodedSize({ fields: list }, list.map(defaultValue));
    if (n > MAX_ENTITY) throw new RangeError(`${name} is ${n} bytes with every field at its initial value; an entity is at most ${MAX_ENTITY}`);
  }
  return { name, fields: list, fieldIndex: new Map(list.map((f, i) => [f.name, i])), restricted: list.some((f) => f.restricted), hidden };
}

/**
 * The built-in kind of a player's presence in a room: one per player while it's connected, and
 * for PRESENCE_GRACE after its last connection drops. Every room has it, after its own kinds.
 */
export const PRESENCE = declare("irt_presence", { player: "string", name: "string", status: "json", connected: "bool" }, ["status"], [], false);

/** The prefix of a bot's player ID, which no player token may have. */
export const BOT_PREFIX = "bot:";

/** Whether a player is one of the room's bots. */
export function isBot(player: string): boolean {
  return player.startsWith(BOT_PREFIX);
}

/** The longest presence name, in characters. */
export const MAX_PRESENCE_NAME = 64;
/** The largest presence status, serialized as JSON, in UTF-8 bytes. */
export const MAX_PRESENCE_STATUS = 1024;

/** Checks a presence name. */
export function presenceName(v: unknown, where: string): string {
  if (typeof v !== "string" || v.length > MAX_PRESENCE_NAME) throw new TypeError(`${where} must be a string of at most ${MAX_PRESENCE_NAME} characters`);
  return v;
}

/** Checks a presence status and returns the copy a client will hold. */
export function presenceStatus(v: unknown, where: string): unknown {
  const copy = coerce("json", v, where);
  const n = utf8Length(JSON.stringify(copy));
  if (n > MAX_PRESENCE_STATUS) throw new RangeError(`${where} is ${n} bytes as JSON; the limit for a presence status is ${MAX_PRESENCE_STATUS}`);
  return copy;
}

/** A field's value before it's set: its initial value, a new copy each call, or its type's zero value. */
export function defaultValue(field: Field): unknown {
  if (field.initial !== undefined) return JSON.parse(field.initial);
  switch (field.type) {
    case "bool":
      return false;
    case "string":
      return "";
    case "bytes":
      return new Uint8Array(0);
    case "json":
      return null;
    case "quat":
      return IDENTITY;
    default:
      return 0;
  }
}

const IDENTITY: Quat = Object.freeze({ x: 0, y: 0, z: 0, w: 1 });

/** When each kind's fields last logged a refused write, so a bad value written every tick logs once a minute. */
const refusedAt = new WeakMap<Kind, Map<number, number>>();

/**
 * Logs a value room or stepper code wrote that its field can't hold, such as a fraction in a u16
 * or NaN in an f32, which `coerce()` threw `e` for. The caller refuses the write rather than
 * throwing, so one bad value doesn't stop the room for everyone, or a client's prediction; the
 * stack points at the code that wrote it.
 */
export function refuseWrite(kind: Kind, field: number, e: unknown, outcome: string): void {
  let at = refusedAt.get(kind);
  if (!at) refusedAt.set(kind, (at = new Map()));
  const now = Date.now();
  if ((at.get(field) ?? -Infinity) > now - 60_000) return;
  at.set(field, now);
  const err = e as Error;
  console.error(`${err.message}; the write was refused and ${outcome}. Writes of this field that fail again in the next minute aren't logged.
${err.stack ?? ""}`);
}

/**
 * Normalises a value the way the encoder will, so both sides hold the same number. `max` is a
 * string field's bound from string(max).
 */
export function coerce(type: FieldType, v: unknown, where: string, max?: number): unknown {
  switch (type) {
    case "bool":
      if (typeof v !== "boolean") throw new TypeError(`${where} must be a boolean`);
      return v;
    case "string": {
      if (typeof v !== "string") throw new TypeError(`${where} must be a string`);
      if (max !== undefined && v.length > max) throw new RangeError(`${where} is ${v.length} characters; the limit for it is ${max}`);
      const n = utf8Length(v);
      if (n > MAX_STRING_FIELD) throw new RangeError(`${where} is ${n} bytes of UTF-8; the limit for a string field is ${MAX_STRING_FIELD}`);
      return v;
    }
    case "bytes":
      if (!(v instanceof Uint8Array)) throw new TypeError(`${where} must be a Uint8Array`);
      if (v.length > MAX_BYTES_FIELD) throw new RangeError(`${where} is ${v.length} bytes; the limit for a bytes field is ${MAX_BYTES_FIELD}`);
      return v;
    case "json": {
      let text: string | undefined;
      try {
        text = JSON.stringify(v ?? null);
      } catch (e) {
        throw new TypeError(`${where} must be JSON-serializable: ${(e as Error).message}`);
      }
      if (text === undefined) throw new TypeError(`${where} must be JSON-serializable`);
      const n = utf8Length(text);
      if (n > MAX_JSON_FIELD) throw new RangeError(`${where} is ${n} bytes as JSON; the limit for a json field is ${MAX_JSON_FIELD}`);
      // A copy, as clients will hold it, so later mutation of the caller's object changes nothing.
      return JSON.parse(text);
    }
    case "f32":
    case "angle":
    case "f64": {
      if (typeof v !== "number") throw new TypeError(`${where} must be a number`);
      const n = type === "f64" ? v : Math.fround(v);
      if (!Number.isFinite(n)) throw new RangeError(`${where} must be a finite number, not ${v}${Object.is(n, v) ? "" : ` (${n} as an f32)`}`);
      return n;
    }
    case "quat":
      return quat(v, where);
    default: {
      if (typeof v !== "number" || !Number.isInteger(v)) throw new TypeError(`${where} must be an integer, not ${typeof v === "number" ? v : JSON.stringify(v) ?? typeof v}`);
      const [min, max] = INT_RANGE[type]!;
      if (v < min || v > max) throw new RangeError(`${where} is ${v}; ${type} holds ${min} to ${max}`);
      return v;
    }
  }
}

/**
 * A frozen unit quaternion from any object with numeric x, y, z and w, such as a three.js
 * Quaternion. One already of length 1 to f32 precision is kept as is, so coercing a decoded
 * value again gives the same one.
 */
function quat(v: unknown, where: string): Quat {
  const q = v as Record<string, unknown> | null;
  if (typeof q !== "object" || q === null || ![q.x, q.y, q.z, q.w].every((n) => typeof n === "number" && Number.isFinite(n))) {
    throw new TypeError(`${where} must be a quaternion, an object with finite numbers x, y, z and w`);
  }
  const { x, y, z, w } = q as unknown as Quat;
  const length = Math.hypot(x, y, z, w);
  if (length === 0) throw new RangeError(`${where} is a quaternion of length 0, which isn't a rotation`);
  const s = Math.abs(length - 1) < 1e-6 ? 1 : 1 / length;
  return Object.freeze({ x: Math.fround(x * s), y: Math.fround(y * s), z: Math.fround(z * s), w: Math.fround(w * s) });
}

function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

const FIXED_SIZE: Partial<Record<FieldType, number>> = { bool: 1, u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, f32: 4, f64: 8, angle: 4, quat: 16 };

/** The encoded size of an entity's fields, as an enter carries them. */
export function encodedSize(kind: Pick<Kind, "fields">, values: readonly unknown[]): number {
  let n = 0;
  kind.fields.forEach((f, i) => {
    const v = values[i];
    const fixed = FIXED_SIZE[f.type];
    if (fixed !== undefined) n += fixed;
    else if (f.type === "bytes") n += 3 + (v as Uint8Array).length;
    else if (f.type === "string") n += 3 + utf8Length(v as string);
    else n += 3 + utf8Length(JSON.stringify(v ?? null));
  });
  return n;
}

export const INT_RANGE: Record<string, [number, number]> = {
  u8: [0, 0xff],
  u16: [0, 0xffff],
  u32: [0, 0xffffffff],
  i8: [-0x80, 0x7f],
  i16: [-0x8000, 0x7fff],
  i32: [-0x80000000, 0x7fffffff],
};

export function writeValue(w: Writer, type: FieldType, v: unknown): void {
  switch (type) {
    case "bool":
      w.u8(v ? 1 : 0);
      break;
    case "u8":
      w.u8(v as number);
      break;
    case "u16":
      w.u16(v as number);
      break;
    case "u32":
      w.u32(v as number);
      break;
    case "i8":
      w.i8(v as number);
      break;
    case "i16":
      w.i16(v as number);
      break;
    case "i32":
      w.i32(v as number);
      break;
    case "f32":
    case "angle":
      w.f32(v as number);
      break;
    case "f64":
      w.f64(v as number);
      break;
    case "quat": {
      const q = v as Quat;
      w.f32(q.x).f32(q.y).f32(q.z).f32(q.w);
      break;
    }
    case "string":
      w.string(v as string);
      break;
    case "bytes":
      w.bytes(v as Uint8Array);
      break;
    case "json":
      w.string(JSON.stringify(v ?? null));
      break;
  }
}

export function readValue(r: Reader, type: FieldType): unknown {
  switch (type) {
    case "bool":
      return r.u8() !== 0;
    case "u8":
      return r.u8();
    case "u16":
      return r.u16();
    case "u32":
      return r.u32();
    case "i8":
      return r.i8();
    case "i16":
      return r.i16();
    case "i32":
      return r.i32();
    case "f32":
    case "angle":
      return r.f32();
    case "f64":
      return r.f64();
    case "quat":
      return Object.freeze({ x: r.f32(), y: r.f32(), z: r.f32(), w: r.f32() });
    case "string":
      return r.string();
    case "bytes":
      return r.bytes().slice();
    case "json":
      try {
        return JSON.parse(r.string());
      } catch (e) {
        if (e instanceof ProtocolError) throw e;
        throw new ProtocolError("invalid JSON field");
      }
  }
}

const SDK_VERSION = "5.6.0";

/**
 * The kinds a room declares, in order: index 0 is the room's shared state, 1 its private state,
 * then its entity kinds, then PRESENCE. The room and its clients must build it from the same
 * declarations.
 */
export class Schema<S extends Kind<any> = Kind, P extends Kind<any> = Kind, C extends Calls<any> = Calls, E extends Kind<any> = Kind, V extends Kind<any> = Kind<any>> {
  readonly kinds: readonly Kind[];
  readonly hash: bigint;
  readonly state: S;
  readonly private: P;
  readonly entities: readonly E[];
  /** PRESENCE as this copy of the SDK declares it, since a bundle can hold more than one. */
  readonly presence: typeof PRESENCE = PRESENCE;
  /**
   * The version of the SDK that made the schema, which a schema hash mismatch names. Schemas
   * from 5.5.1 and earlier have none.
   */
  readonly sdk: string | undefined = SDK_VERSION;
  readonly calls: C;
  /** The kind a stepper's inputs are encoded with, when the schema declares one; inputs are JSON otherwise. */
  readonly input: Kind | undefined;
  /** The kinds a stepper emits as events, indexed by their place here. */
  readonly events: readonly V[];
  /** The indices of the input kind's fields other clients assume a player holds; empty when inputs aren't held. */
  readonly held: readonly number[];

  constructor(shared: S, priv: P, kinds: readonly E[], calls: C = new Calls({}) as C, input?: Kind<any>, events: readonly V[] = [], held: readonly string[] = []) {
    this.state = shared;
    this.private = priv;
    this.entities = kinds;
    this.calls = calls;
    this.input = input;
    this.events = events;
    if (held.length > 0 && !input) throw new Error("defineSchema's held names fields of the input kind, so the schema needs an input kind");
    this.held = held.map((name) => {
      const i = input!.fieldIndex.get(name);
      if (i === undefined) throw new Error(`${name} isn't a field of ${input!.name}, the schema's input kind, so it can't be held`);
      return i;
    });
    if (new Set(held).size < held.length) throw new Error("defineSchema's held names a field twice");
    this.kinds = [shared, priv, ...kinds, PRESENCE];
    const names = new Set<string>();
    this.kinds.forEach((k, i) => {
      if (i >= 2 && names.has(k.name)) throw new Error(`entity kind ${k.name} is declared twice`);
      names.add(k.name);
    });
    if (shared.fields.some((f) => f.writable) || shared.restricted) {
      throw new Error(`${shared.name} is the room's shared state, which the room always owns; it can't have writable or restricted fields`);
    }
    if (priv.restricted) throw new Error(`${priv.name} is the room's private state, which only its player is sent; it can't have restricted fields`);
    if (shared.hidden || priv.hidden) throw new Error(`${shared.hidden ? shared.name : priv.name} is the room's shared or private state, which is sent to connections; it can't be hidden`);
    if (input && (input.fields.some((f) => f.writable) || input.restricted)) {
      throw new Error(`${input.name} is the schema's input kind, which has no owner; it can't have writable or restricted fields`);
    }
    const keyed = ([[shared, "the room's shared state"], [priv, "the room's private state"], [input, "the schema's input kind"]] as const).find(([k]) => k?.key !== undefined);
    if (keyed) throw new Error(`${keyed[0]!.name} is ${keyed[1]}, which isn't an entity kind; it can't declare a key`);
    if (input?.fields.some((f) => f.initial !== undefined)) {
      throw new Error(`${input.name} is the schema's input kind, whose values come whole from each input; its json fields can't have initial values`);
    }
    const eventNames = new Set<string>();
    for (const e of events) {
      if (eventNames.has(e.name)) throw new Error(`event kind ${e.name} is declared twice`);
      eventNames.add(e.name);
      if (e.fields.some((f) => f.writable) || e.restricted || e.key !== undefined || e.fields.some((f) => f.initial !== undefined)) {
        throw new Error(`${e.name} is an event kind, which is never an entity; it can't have writable, restricted or key fields, or json fields with initial values`);
      }
    }
    // Restricted fields and bounded strings are marked, so only kinds that use them change hash.
    // Live builds' hashes already carry `^`, so changing the mark changes theirs.
    // An initial value is described last, as it can hold any character.
    const describe = (k: Kind) =>
      `${k.name}${k.hidden ? "?" : ""}{${k.fields.map((f) => `${f.name}:${f.type}${f.max === undefined ? "" : `(${f.max})`}${f.writable ? "!" : ""}${f.restricted ? "^" : ""}${f.initial === undefined ? "" : `=${f.initial}`}`).join(",")}}`;
    // Without an input kind the hash is what it was before schemas could declare one.
    this.hash = fnv1a64(
      this.kinds.map(describe).join(";") +
        (input ? `;input:${describe(input)}` : "") +
        (held.length > 0 ? `;held:${held.join(",")}` : "") +
        (events.length > 0 ? `;events:${events.map(describe).join(";")}` : ""),
    );
  }

  eventIndex(event: Kind<any>): number {
    const i = (this.events as readonly Kind<any>[]).indexOf(event);
    if (i < 0) throw new Error(`${event.name} isn't one of this room's schema's events; list it in defineSchema's events`);
    return i;
  }

  event(index: number): Kind {
    const k = this.events[index];
    if (!k) throw new ProtocolError(`unknown event kind ${index}`);
    return k;
  }

  indexOf(kind: Kind<any>): number {
    const i = this.kinds.indexOf(kind);
    if (i < 0) throw new Error(`entity kind ${kind.name} isn't declared in this room's schema`);
    return i;
  }

  kind(index: number): Kind {
    const k = this.kinds[index];
    if (!k) throw new ProtocolError(`unknown entity kind ${index}`);
    return k;
  }
}

const SCHEMA_OPTIONS = ["state", "private", "entities", "calls", "input", "events", "held"];

/**
 * Declares a room's schema once, in a module the room and its clients both import. Without
 * `state` or `private`, the room has an empty one; without `calls`, it has none.
 */
export function defineSchema<S extends Kind<any> = Kind<{}>, P extends Kind<any> = Kind<{}>, C extends Calls<any> = Calls, E extends Kind<any> = never, V extends Kind<any> = Kind<any>>(decl: {
  state?: S;
  private?: P;
  entities?: readonly E[];
  calls?: C;
  /**
   * A kind declaring a stepper's input fields, so inputs go as binary in that layout rather than
   * as JSON. It's never created as an entity; type the stepper with its `ValuesOf`.
   */
  input?: Kind<any>;
  /**
   * Kinds a stepper emits as events with `world.emit`, each field of the event's payload. They're
   * never created as entities.
   */
  events?: readonly V[];
  /**
   * Fields of the input kind the room sends other clients after each input, so their predictions
   * step this player as if still holding them until the next. Leave out one-shots such as a jump
   * or a shot, which would repeat every predicted tick, and anything other players mustn't see;
   * a held input has those at their zero value.
   */
  held?: readonly string[];
}): Schema<S, P, C, E, V> {
  // TypeScript catches an unknown option only in an object literal, and plain JavaScript never.
  const unknown = Object.keys(decl).filter((k) => !SCHEMA_OPTIONS.includes(k));
  if (unknown.length > 0) {
    throw new Error(`defineSchema has no option ${unknown.join(" or ")}; its options are ${SCHEMA_OPTIONS.slice(0, -1).join(", ")} and ${SCHEMA_OPTIONS.at(-1)}`);
  }
  return new Schema((decl.state ?? entity("state", {})) as S, (decl.private ?? entity("private", {})) as P, decl.entities ?? [], decl.calls, decl.input, decl.events, decl.held);
}

/** FNV-1a 64 of a schema's description, which tests/vectors/schema-hash.json checks. */
export function fnv1a64(s: string): bigint {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(s)) {
    h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
  }
  return h;
}

/** A schema hash as build manifests write it: `0x` and 16 lowercase hex digits. */
export function hashHex(hash: bigint): string {
  return `0x${hash.toString(16).padStart(16, "0")}`;
}

/** The shared state's entity ID, which a stepper reads it by: `world.get(SHARED_ID)`. */
export const SHARED_ID = 0;
/** Entity ID 1 is the private state; rooms assign IDs from 2. */
export const PRIVATE_ID = 1;
export const FIRST_ENTITY_ID = 2;
/**
 * The first of the entity IDs kept for a client's predicted spawns, up to the top of the u32s. A
 * room's automatic IDs stop below it, and it refuses explicit IDs in it.
 */
export const FIRST_PROVISIONAL_ID = 0xfff0_0000;
/** The most creations one input's step may make, of all kinds together, on the room and in a prediction. */
export const MAX_SPAWNS = 64;
