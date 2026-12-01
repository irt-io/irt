import { ProtocolError, Reader, Writer } from "./bytes.js";
import { entity, type FieldType, type Kind, Schema } from "./entity.js";

/** Chunk flag: the chunk's records begin with a full state, so playback can seek to it. */
export const CHUNK_FULL = 1;

/** Record entries: a state op of the room, an op of one player's private state, a broadcast. */
export const ENTRY_OP = 0;
export const ENTRY_PRIVATE = 1;
export const ENTRY_MESSAGE = 2;

const HEADER_FORMAT = 1;
const FILE_FORMAT = 1;
const HEADER_PRIVATE = 1;
const HEADER_MESSAGES = 2;
const MAGIC = [0x49, 0x52, 0x54, 0x52];

/** What a replay's header says: how it was recorded and the declarations it was recorded with. */
export interface ReplayHeader {
  tickRate: number;
  /** Wall-clock milliseconds when recording began. */
  startedAt: number;
  /** Whether players' private state was recorded. */
  private: boolean;
  /** Whether the room's broadcasts were recorded. */
  messages: boolean;
  /** The room's kinds as declared when it recorded, without presence. */
  kinds: { name: string; fields: [string, FieldType][] }[];
}

/**
 * Encodes the header a recording starts with. It carries the room's declarations, as room state
 * does, so a replay stays readable after the kinds change.
 */
export function encodeReplayHeader(schema: Schema, h: Omit<ReplayHeader, "kinds">): Uint8Array {
  const w = new Writer(1024);
  w.u8(HEADER_FORMAT).varint(h.tickRate).f64(h.startedAt);
  w.u8((h.private ? HEADER_PRIVATE : 0) | (h.messages ? HEADER_MESSAGES : 0));
  const kinds = schema.kinds.slice(0, -1);
  w.varint(kinds.length);
  for (const k of kinds) {
    w.string(k.name).varint(k.fields.length);
    for (const f of k.fields) w.string(f.name).string(f.type);
  }
  return w.finish();
}

export function decodeReplayHeader(bytes: Uint8Array): ReplayHeader {
  const r = new Reader(bytes);
  const format = r.u8();
  if (format !== HEADER_FORMAT) throw new ProtocolError(`replay header format ${format} isn't supported`);
  const tickRate = r.varint();
  const startedAt = r.f64();
  const flags = r.u8();
  const kinds: ReplayHeader["kinds"] = [];
  const n = r.varint();
  for (let i = 0; i < n; i++) {
    const name = r.string();
    const fields: [string, FieldType][] = [];
    const m = r.varint();
    for (let j = 0; j < m; j++) fields.push([r.string(), r.string() as FieldType]);
    kinds.push({ name, fields });
  }
  r.end();
  if (kinds.length < 2) throw new ProtocolError("replay header has no shared or private kind");
  return { tickRate, startedAt, private: (flags & HEADER_PRIVATE) !== 0, messages: (flags & HEADER_MESSAGES) !== 0, kinds };
}

/**
 * The schema to play a replay with. A recorded kind whose fields match a kind of `current` by
 * name, order and type is that kind, so a game's own kind objects find its entities; any other
 * is rebuilt from the header.
 */
export function replaySchema(header: ReplayHeader, current?: Schema): Schema {
  const byName = new Map<string, Kind>();
  for (const k of current?.kinds.slice(0, -1) ?? []) byName.set(k.name, k);
  const kinds = header.kinds.map(({ name, fields }) => {
    const known = byName.get(name);
    if (known && known.fields.length === fields.length && known.fields.every((f, i) => f.name === fields[i]![0] && f.type === fields[i]![1])) {
      return known;
    }
    try {
      return entity(name, Object.fromEntries(fields));
    } catch (e) {
      throw new ProtocolError(`replay declares kind ${name}, which this SDK can't read: ${(e as Error).message}`);
    }
  });
  return new Schema(kinds[0]!, kinds[1]!, kinds.slice(2));
}

/** A chunk as stored: flags, its tick, and its records. Replay objects are chunks back to back. */
export function encodeStoredChunk(flags: number, tick: number, records: Uint8Array): Uint8Array {
  return new Writer(records.length + 16).u8(flags).varint(tick).bytes(records).finish();
}

/**
 * The start of a replay file: magic, format, the tick playback starts at (0 for the first) and
 * the header. Stored chunks follow it to the end.
 */
export function encodeReplayFileHead(fromTick: number, header: Uint8Array): Uint8Array {
  const w = new Writer(header.length + 16);
  for (const b of MAGIC) w.u8(b);
  return w.u8(FILE_FORMAT).varint(fromTick).bytes(header).finish();
}

export interface ReplayChunk {
  flags: number;
  tick: number;
  records: Uint8Array;
}

export interface ReplayFile {
  fromTick: number;
  header: ReplayHeader;
  /** The header as recorded, to copy into a clip. */
  headerBytes: Uint8Array;
  chunks: ReplayChunk[];
}

/** Decodes a replay or clip file as downloaded. Throws ProtocolError when it's malformed. */
export function decodeReplayFile(bytes: Uint8Array): ReplayFile {
  const r = new Reader(bytes);
  for (const b of MAGIC) if (r.u8() !== b) throw new ProtocolError("not a replay file");
  const format = r.u8();
  if (format !== FILE_FORMAT) throw new ProtocolError(`replay file format ${format} isn't supported`);
  const fromTick = r.varint();
  const headerBytes = r.bytes();
  const header = decodeReplayHeader(headerBytes);
  const chunks: ReplayChunk[] = [];
  while (r.remaining > 0) chunks.push({ flags: r.u8(), tick: r.varint(), records: r.bytes() });
  return { fromTick, header, headerBytes, chunks };
}
