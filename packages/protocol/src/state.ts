import { ProtocolError, Reader, Writer } from "./bytes.js";
import { type Kind, readValue, type Schema, writeValue } from "./entity.js";

/** Part flag: the last part of a state update; apply the update once it arrives. */
export const PART_END = 1;
/** Part flag: a full resync; drop every entity before applying. */
export const PART_RESET = 2;
/** Part flag, from client protocol 3: the ops after the header are raw DEFLATE (RFC 1951). */
export const PART_DEFLATE = 4;
/**
 * Part flag, from client protocol 3: a resync after a resume, applied on top of what the client
 * holds rather than replacing it.
 */
export const PART_RESUME = 8;

/** Room state updates are split into parts of about this size. */
export const MAX_PART = 60 * 1024;

const OP_ENTER = 1;
const OP_CHANGE = 2;
const OP_LEAVE = 3;
const OP_OWNER = 4;
const OP_CORRECT = 5;
const OP_SPAWN = 6;
const OP_EVENT = 7;
const OP_HELD = 8;

export interface Patch {
  offset: number;
  bytes: Uint8Array;
}

export type FieldChange = { field: number; value: unknown } | { field: number; patches: Patch[] };

/** An owner is a player ID, or "" for the room. */
export type Op =
  | { op: "enter"; kind: number; id: number; owner: string; values: unknown[] }
  | { op: "change"; id: number; changes: FieldChange[] }
  | { op: "owner"; id: number; owner: string }
  /** The room's values for writable fields, sent only to the entity's owner. */
  | { op: "correct"; id: number; changes: FieldChange[] }
  | { op: "leave"; id: number }
  /** An event the room's stepper emitted for this connection's player, sent only to that player. */
  | { op: "event"; event: number; values: unknown[] }
  /**
   * The entity `id` the room's step made from this connection's input `seq`: the `n`-th of kind
   * index `kind` that input made in the step, from 0. Sent only to that connection, from client
   * protocol 10, whether or not it sees the entity.
   */
  | { op: "spawn"; id: number; seq: number; kind: number; n: number }
  /**
   * The held fields of the input of `player` that the room ran last, in the order the schema's
   * `held` names them, or undefined once the player has none. Sent only by rooms whose schema
   * declares `held`.
   */
  | { op: "held"; player: string; values: unknown[] | undefined };

export interface Part {
  flags: number;
  /** One per flush of the room, from 1 in each generation. */
  update: number;
  /** The tick the update was flushed at, or 0 in a room without ticks. */
  tick: number;
  generation: number;
  ops: Op[];
}

/** Encodes which entity a step made from a connection's input; see the `spawn` op. */
export function encodeSpawn(id: number, seq: number, kind: number, n: number): Uint8Array {
  return new Writer().u8(OP_SPAWN).varint(id).varint(seq).varint(kind).u8(n).finish();
}

/** Encodes an event a stepper emitted, with its kind's index in the schema's events and every field. */
export function encodeEvent(schema: Schema, event: Kind, values: readonly unknown[]): Uint8Array {
  const w = new Writer();
  w.u8(OP_EVENT).varint(schema.eventIndex(event));
  event.fields.forEach((f, i) => writeValue(w, f.type, values[i]));
  return w.finish();
}

/** Encodes a player's held input fields, in the order the schema's `held` names them, or undefined for none. */
export function encodeHeld(schema: Schema, player: string, values: readonly unknown[] | undefined): Uint8Array {
  const w = new Writer();
  w.u8(OP_HELD).string(player).u8(values ? 1 : 0);
  if (values) schema.held.forEach((f, i) => writeValue(w, schema.input!.fields[f]!.type, values[i]));
  return w.finish();
}

/** Encodes an entity entering a view, with every field and its owner, "" for the room. */
export function encodeEnter(schema: Schema, kind: Kind, id: number, values: readonly unknown[], owner = ""): Uint8Array {
  const w = new Writer();
  w.u8(OP_ENTER).varint(schema.indexOf(kind)).varint(id).string(owner);
  kind.fields.forEach((f, i) => writeValue(w, f.type, values[i]));
  return w.finish();
}

/** Encodes one entity's changes for a tick. The body is length-prefixed so clients can skip unknown IDs. */
export function encodeChange(kind: Kind, id: number, changes: readonly FieldChange[]): Uint8Array {
  return new Writer().u8(OP_CHANGE).varint(id).bytes(encodeChanges(kind, changes)).finish();
}

/** Encodes a correction, in the same format as a change. */
export function encodeCorrect(kind: Kind, id: number, changes: readonly FieldChange[]): Uint8Array {
  return new Writer().u8(OP_CORRECT).varint(id).bytes(encodeChanges(kind, changes)).finish();
}

export function encodeOwner(id: number, owner: string): Uint8Array {
  return new Writer().u8(OP_OWNER).varint(id).string(owner).finish();
}

/** Encodes field changes without an op or ID, as changes, corrections and owner writes carry them. */
export function encodeChanges(kind: Kind, changes: readonly FieldChange[]): Uint8Array {
  const body = new Writer();
  body.varint(changes.length);
  for (const c of changes) {
    if ("patches" in c) {
      body.varint(c.field * 2 + 1).varint(c.patches.length);
      for (const p of c.patches) body.varint(p.offset).bytes(p.bytes);
    } else {
      body.varint(c.field * 2);
      writeValue(body, kind.fields[c.field]!.type, c.value);
    }
  }
  return body.finish();
}

export function encodeLeave(id: number): Uint8Array {
  return new Writer().u8(OP_LEAVE).varint(id).finish();
}

/**
 * Packs encoded ops into state update parts of about MAX_PART bytes each. The last part
 * carries PART_END. An op larger than MAX_PART gets a part of its own.
 */
export function packParts(update: number, tick: number, generation: number, reset: boolean, ops: readonly Uint8Array[]): Uint8Array[] {
  const parts: Uint8Array[] = [];
  let w = header(update, tick, generation, reset ? PART_RESET : 0);
  let empty = true;
  for (const op of ops) {
    if (!empty && w.length + op.length > MAX_PART) {
      parts.push(w.finish());
      w = header(update, tick, generation, 0);
      empty = true;
    }
    w.raw(op);
    empty = false;
  }
  const last = w.finish();
  last[0]! |= PART_END;
  parts.push(last);
  return parts;
}

function header(update: number, tick: number, generation: number, flags: number): Writer {
  return new Writer(1024).u8(flags).varint(update).varint(tick).varint(generation);
}

/** Where a part's ops start: after its flags, update number, tick and generation. */
export function opsOffset(part: Uint8Array): number {
  const r = new Reader(part);
  r.u8();
  r.varint();
  r.varint();
  r.varint();
  return part.length - r.remaining;
}

/**
 * Decodes a state update part. `kindOf` returns the kind index of an entity the client
 * holds; changes to entities it doesn't hold are skipped.
 */
export function decodePart(part: Uint8Array, schema: Schema, kindOf: (id: number) => number | undefined): Part {
  const r = new Reader(part);
  const flags = r.u8();
  const update = r.varint();
  const tick = r.varint();
  const generation = r.varint();
  const ops: Op[] = [];
  // Entities entered earlier in this part aren't in the client's store yet.
  const entered = new Map<number, number>();
  const lookup = (id: number) => entered.get(id) ?? kindOf(id);
  while (r.remaining > 0) {
    const op = readOp(r, schema, lookup);
    if (!op) continue;
    if (op.op === "enter") entered.set(op.id, op.kind);
    else if (op.op === "leave") entered.delete(op.id);
    ops.push(op);
  }
  return { flags, update, tick, generation, ops };
}

/**
 * Reads one op as written by the encode functions above. Returns undefined for a change or
 * correction to an entity `kindOf` doesn't know, after skipping its bytes.
 */
export function readOp(r: Reader, schema: Schema, kindOf: (id: number) => number | undefined): Op | undefined {
  const op = r.u8();
  if (op === OP_ENTER) {
    const kind = r.varint();
    const id = r.varint();
    const owner = r.string();
    const k = schema.kind(kind);
    return { op: "enter", kind, id, owner, values: k.fields.map((f) => readValue(r, f.type)) };
  }
  if (op === OP_CHANGE || op === OP_CORRECT) {
    const id = r.varint();
    const body = r.bytes();
    const kind = kindOf(id);
    if (kind === undefined) return undefined;
    return { op: op === OP_CHANGE ? "change" : "correct", id, changes: decodeChanges(body, schema.kind(kind)) };
  }
  if (op === OP_OWNER) return { op: "owner", id: r.varint(), owner: r.string() };
  if (op === OP_LEAVE) return { op: "leave", id: r.varint() };
  if (op === OP_SPAWN) return { op: "spawn", id: r.varint(), seq: r.varint(), kind: r.varint(), n: r.u8() };
  if (op === OP_EVENT) {
    const event = r.varint();
    return { op: "event", event, values: schema.event(event).fields.map((f) => readValue(r, f.type)) };
  }
  if (op === OP_HELD) {
    const player = r.string();
    if (r.u8() === 0) return { op: "held", player, values: undefined };
    if (!schema.input) throw new ProtocolError("a held op for a schema without an input kind");
    return { op: "held", player, values: schema.held.map((f) => readValue(r, schema.input!.fields[f]!.type)) };
  }
  throw new ProtocolError(`unknown state op ${op}`);
}

/** Decodes field changes as encodeChanges writes them. */
export function decodeChanges(body: Uint8Array, kind: Kind): FieldChange[] {
  const r = new Reader(body);
  const n = r.varint();
  const changes: FieldChange[] = [];
  for (let i = 0; i < n; i++) {
    const tag = r.varint();
    const field = Math.floor(tag / 2);
    const f = kind.fields[field];
    if (!f) throw new ProtocolError(`unknown field ${field} of ${kind.name}`);
    if (tag % 2 === 1) {
      const count = r.varint();
      const patches: Patch[] = [];
      for (let j = 0; j < count; j++) patches.push({ offset: r.varint(), bytes: r.bytes().slice() });
      changes.push({ field, patches });
    } else {
      changes.push({ field, value: readValue(r, f.type) });
    }
  }
  r.end();
  return changes;
}

/** Applies byte-range patches to a bytes field, growing it when a patch writes past the end. */
export function applyPatches(current: Uint8Array, patches: readonly Patch[]): Uint8Array {
  let end = current.length;
  for (const p of patches) end = Math.max(end, p.offset + p.bytes.length);
  const out = end === current.length ? current.slice() : new Uint8Array(end);
  if (out !== current && end !== current.length) out.set(current);
  for (const p of patches) out.set(p.bytes, p.offset);
  return out;
}
