import {
  applyPatches,
  defaultValue,
  entity,
  type FieldType,
  type Kind,
  PRIVATE_ID,
  ProtocolError,
  Reader,
  readOp,
  readValue,
  Schema,
  SHARED_ID,
  Writer,
  writeValue,
} from "@irtio/protocol";
import type { BotRecord, FillLevel } from "./bots.js";
import { MAX_LARGE_FRAME } from "./frames.js";
import type { Rec } from "./entities.js";

/**
 * Room state as plain data, the form migrations read and return. Private state is keyed by
 * player ID, with the wall-clock time each player was last connected in `privateSeen`;
 * `stepper` is what the stepper's `save` returned, bytes or JSON.
 */
export interface RoomState {
  version: number;
  tick: number;
  savedAt: number;
  nextId: number;
  state: Record<string, unknown>;
  private: Record<string, Record<string, unknown>>;
  privateSeen: Record<string, number>;
  /** `owner` is the player that owns the entity; it's absent when the room does. */
  entities: { id: number; kind: string; values: Record<string, unknown>; owner?: string }[];
  stepper: unknown;
  /** The room's own bans, from `room.ban`. */
  bans?: RoomBan[];
  /** The room's voice mutes, from `room.muteVoice`. */
  mutes?: RoomMute[];
  /** The room's bots, from `room.bots`. A migration can change them, such as a bot's data. */
  bots?: BotRecord[];
  /** The number in the next bot's player ID. */
  nextBot?: number;
  /** The fill level from `room.bots.fill`, when one is set. A migration can change it. */
  fill?: FillLevel;
  /** The room's unnamed alarm, from `room.setAlarm`, in wall-clock milliseconds. */
  alarm?: number;
  /** The room's named alarms, from `room.setAlarm` with a name, by name, when it has any. */
  alarms?: Record<string, number>;
  /** Who was in the room when it went to sleep, which a sleep alone saves. */
  slept?: Slept;
  /**
   * The people whose presence hadn't ended when the room state was last saved, with no sleep. A
   * hibernation ends everyone's first, so they're people a crash left in the room.
   */
  present?: string[];
}

/** The presence and connections a room saves when it goes to sleep, so no one leaves. */
export interface Slept {
  /** People's presence; bots' is rebuilt from the bots. `status` is the status's JSON value. */
  presence: { player: string; name: string; status: unknown }[];
  /** `meta` and `data` are JSON values; `id` is the connection's ID in the generation that slept. */
  connections: { player: string; id: number; meta: unknown; protocol: number; data: Record<string, any> }[];
}

/** A player the room muted with `room.muteVoice`. */
export interface RoomMute {
  readonly player: string;
  /** When the mute lifts, in wall-clock milliseconds; null for never. */
  readonly expiresAt: number | null;
}

/** A player the room banned with `room.ban`. */
export interface RoomBan {
  readonly player: string;
  /** The close reason the player's connections get; "" for none. */
  readonly reason: string;
  /** When the ban lifts, in wall-clock milliseconds as `Date.now()` gives them; null for never. */
  readonly expiresAt: number | null;
}

/** An up migration: takes room state at the version before its key and returns it at its key. */
export type Migration = (state: RoomState) => RoomState;

// Format 3 adds the room's bans, format 4 its voice mutes, format 5 its bots, format 6 its alarm
// and format 7, which only a sleep writes, its presence and connections. Format 8 adds the bots'
// fill level after the alarm, then a byte saying whether a sleep's presence and connections
// follow. Format 9 adds the named alarms last, and reads a fill level of 0 players as none. A
// room's base is written in the oldest format that holds what it has, so a rollback to a
// build whose room SDK predates a format can still read a base that doesn't use it. Log ops, such
// as SCOPE_ALARM's, are written whatever the base's format.
const FORMAT_2 = 2;
const FORMAT_3 = 3;
const FORMAT_4 = 4;
const FORMAT_5 = 5;
const FORMAT_6 = 6;
const FORMAT_7 = 7;
const FORMAT_8 = 8;
const FORMAT = 9;
const SCOPE_ROOM = 0;
const SCOPE_PRIVATE = 1;
const SCOPE_BAN = 2;
const SCOPE_UNBAN = 3;
const SCOPE_MUTE = 4;
const SCOPE_UNMUTE = 5;
const SCOPE_BOT = 6;
const SCOPE_UNBOT = 7;
const SCOPE_ALARM = 8;
const SCOPE_FILL = 9;
const SCOPE_NAMED_ALARM = 10;
// A person's presence starting or ending is logged as a change op to the private state's ID in
// the room's scope, which no entity has, with the record in its body. A reader before presence
// was logged skips a change to an entity it doesn't know, so a rollback to a build on an older
// room SDK still reads the log. Presence is never in the base: the first batch after a base logs
// everyone present again.
const OP_CHANGE = 2;
const PRESENCE_STARTED = 1;
const PRESENCE_ENDED = 0;
const STEPPER_NONE = 0;
const STEPPER_JSON = 1;
const STEPPER_BYTES = 2;

/** Room state is at most this size, an extra large room's limit. */
export const MAX_ROOM_STATE = 32 * 1024 * 1024;
/**
 * The largest base a room may save: an eighth past `limit`, which writes that grow room state
 * don't pass, for growth they don't count. The host daemon keeps the same bound.
 */
export function overLimitCeiling(limit: number): number {
  return limit + limit / 8;
}

/**
 * The most base and log a parent holds for a room before stopping it: twice `limit`, kept small
 * enough that a `start-room` carrying them fits its frame. The host daemon keeps the same bound.
 */
export function maxStoredState(limit: number): number {
  return Math.min(2 * limit, MAX_LARGE_FRAME - 2 * 1024 * 1024);
}

export interface BaseHeader {
  version: number;
  tick: number;
  savedAt: number;
  nextId: number;
}

/**
 * Encodes a full base. It carries the declarations it was written with, so a later build can
 * decode it before migrating.
 */
export function encodeBase(
  schema: Schema,
  h: BaseHeader,
  shared: Rec,
  privates: Iterable<Rec>,
  seen: ReadonlyMap<string, number>,
  entities: Iterable<Rec>,
  stepper: unknown,
  bans: readonly RoomBan[],
  mutes: readonly RoomMute[] = [],
  bots: readonly BotRecord[] = [],
  nextBot = 1,
  alarm?: number,
  slept?: Slept,
  fill?: FillLevel,
  alarms: readonly { name: string; at: number }[] = [],
): Uint8Array {
  const w = new Writer(4096);
  const format = alarms.length > 0
    ? FORMAT
    : fill
    ? FORMAT_8
    : slept
      ? FORMAT_7
      : alarm !== undefined
      ? FORMAT_6
      : bots.length > 0 || nextBot > 1
        ? FORMAT_5
        : mutes.length > 0
          ? FORMAT_4
          : bans.length > 0
            ? FORMAT_3
            : FORMAT_2;
  w.u8(format).varint(h.version).varint(h.tick).f64(h.savedAt).varint(h.nextId);
  // Presence isn't room state, so the built-in kind after the room's own isn't written.
  const kinds = schema.kinds.slice(0, -1);
  w.varint(kinds.length);
  for (const k of kinds) {
    w.string(k.name).varint(k.fields.length);
    for (const f of k.fields) w.string(f.name).string(f.type);
  }
  writeValues(w, shared);
  const priv = [...privates];
  w.varint(priv.length);
  for (const p of priv) {
    w.string(p.privateTo!).f64(seen.get(p.privateTo!) ?? h.savedAt);
    writeValues(w, p);
  }
  const ents = [...entities];
  w.varint(ents.length);
  for (const e of ents) {
    w.varint(e.kindIndex).varint(e.id).string(e.owner ?? "");
    writeValues(w, e);
  }
  if (stepper === undefined) w.u8(STEPPER_NONE);
  else if (stepper instanceof Uint8Array) w.u8(STEPPER_BYTES).bytes(stepper);
  else w.u8(STEPPER_JSON).string(JSON.stringify(stepper));
  if (format >= FORMAT_3) {
    w.varint(bans.length);
    for (const b of bans) writeBan(w, b);
  }
  if (format >= FORMAT_4) {
    w.varint(mutes.length);
    for (const m of mutes) writeMute(w, m);
  }
  if (format >= FORMAT_5) {
    w.varint(nextBot).varint(bots.length);
    for (const b of bots) writeBot(w, b);
  }
  if (format >= FORMAT_6) w.f64(alarm ?? 0);
  if (format >= FORMAT_8) w.varint(fill?.players ?? 0).string(fill?.behaviour ?? "").u8(slept ? 1 : 0);
  if (slept) {
    w.varint(slept.presence.length);
    for (const p of slept.presence) w.string(p.player).string(p.name).string(JSON.stringify(p.status ?? null));
    w.varint(slept.connections.length);
    for (const c of slept.connections) w.string(c.player).varint(c.id).string(JSON.stringify(c.meta ?? null)).varint(c.protocol).string(JSON.stringify(c.data));
  }
  if (format >= FORMAT) {
    w.varint(alarms.length);
    for (const a of alarms) w.string(a.name).f64(a.at);
  }
  return w.finish();
}

function writeBot(w: Writer, b: BotRecord): void {
  w.string(b.player).string(b.behaviour).string(b.name).string(JSON.stringify(b.status)).string(JSON.stringify(b.data));
}

function readBot(r: Reader): BotRecord {
  const player = r.string();
  const behaviour = r.string();
  const name = r.string();
  const status = JSON.parse(r.string()) as unknown;
  const data = JSON.parse(r.string()) as Record<string, any>;
  return { player, behaviour, name, status, data };
}

/** The number in a bot's player ID, `bot:<n>`. */
function botNumber(player: string): number {
  return Number(player.slice(player.indexOf(":") + 1)) || 0;
}

function writeMute(w: Writer, m: RoomMute): void {
  w.string(m.player).f64(m.expiresAt ?? 0);
}

function readMute(r: Reader): RoomMute {
  const player = r.string();
  const at = r.f64();
  return { player, expiresAt: at === 0 ? null : at };
}

function writeBan(w: Writer, b: RoomBan): void {
  w.string(b.player).string(b.reason).f64(b.expiresAt ?? 0);
}

function readBan(r: Reader): RoomBan {
  const player = r.string();
  const reason = r.string();
  const at = r.f64();
  return { player, reason, expiresAt: at === 0 ? null : at };
}

function writeValues(w: Writer, rec: Rec): void {
  rec.kind.fields.forEach((f, i) => writeValue(w, f.type, rec.values[i]));
}

/**
 * One op in a log batch: a state op as clients get it, for the room or one player's private
 * state, a room ban or voice mute made or lifted, a bot added, changed or removed, or an alarm
 * set, or cleared with 0: the unnamed alarm without a `name`.
 */
export type LogOp =
  | { player?: string; op: Uint8Array }
  | { ban: RoomBan }
  | { unban: string }
  | { mute: RoomMute }
  | { unmute: string }
  | { bot: BotRecord }
  | { unbot: string }
  | { alarm: number; name?: string }
  | { fill: FillLevel | null }
  | { present: string }
  | { absent: string };

export function encodeBatch(savedAt: number, tick: number, nextId: number, ops: readonly LogOp[]): Uint8Array {
  const w = new Writer(1024);
  w.f64(savedAt).varint(tick).varint(nextId);
  for (const o of ops) {
    if ("ban" in o) writeBan(w.u8(SCOPE_BAN), o.ban);
    else if ("unban" in o) w.u8(SCOPE_UNBAN).string(o.unban);
    else if ("mute" in o) writeMute(w.u8(SCOPE_MUTE), o.mute);
    else if ("unmute" in o) w.u8(SCOPE_UNMUTE).string(o.unmute);
    else if ("bot" in o) writeBot(w.u8(SCOPE_BOT), o.bot);
    else if ("unbot" in o) w.u8(SCOPE_UNBOT).string(o.unbot);
    else if ("alarm" in o) {
      // The unnamed alarm keeps its own scope, so a room that names none writes only what a
      // runtime from before named alarms reads.
      if (o.name) w.u8(SCOPE_NAMED_ALARM).string(o.name).f64(o.alarm);
      else w.u8(SCOPE_ALARM).f64(o.alarm);
    }
    else if ("fill" in o) w.u8(SCOPE_FILL).varint(o.fill?.players ?? 0).string(o.fill?.behaviour ?? "");
    else if ("present" in o || "absent" in o) {
      const body = new Writer(64);
      if ("present" in o) body.u8(PRESENCE_STARTED).string(o.present);
      else body.u8(PRESENCE_ENDED).string(o.absent);
      w.u8(SCOPE_ROOM).u8(OP_CHANGE).varint(PRIVATE_ID).bytes(body.finish());
    }
    else {
      if (o.player === undefined) w.u8(SCOPE_ROOM);
      else w.u8(SCOPE_PRIVATE).string(o.player);
      w.raw(o.op);
    }
  }
  return w.finish();
}

/** Decodes a base and replays its log on it. Throws ProtocolError when either is malformed. */
export function decodeRoomState(base: Uint8Array, log: readonly Uint8Array[]): RoomState {
  return decodeDeclared(base, log).data;
}

/** Decodes a base and replays its log on it, as decodeRoomState does, with the kinds the base declares. */
export function decodeDeclared(base: Uint8Array, log: readonly Uint8Array[]): { data: RoomState; declared: DeclaredKind[] } {
  try {
    return decode(base, log);
  } catch (e) {
    if (e instanceof ProtocolError) throw e;
    throw new ProtocolError(`room state is malformed: ${(e as Error).message}`);
  }
}

/** The kinds a base declares, shared and private state first, each field with its type. */
export interface DeclaredKind {
  name: string;
  fields: { name: string; type: FieldType }[];
}

/**
 * A base's room state version and the kinds it was written with, without decoding its values,
 * for comparing with a build's schema. Throws ProtocolError when it's malformed.
 */
export function roomStateDeclarations(base: Uint8Array): { version: number; kinds: DeclaredKind[] } {
  try {
    const { header, kinds } = readHead(new Reader(base));
    return { version: header.version, kinds };
  } catch (e) {
    if (e instanceof ProtocolError) throw e;
    throw new ProtocolError(`room state is malformed: ${(e as Error).message}`);
  }
}

function readHead(r: Reader): { format: number; header: BaseHeader; kinds: DeclaredKind[] } {
  const format = r.u8();
  if (format < FORMAT_2 || format > FORMAT) throw new ProtocolError(`room state format ${format} isn't supported`);
  const header = { version: r.varint(), tick: r.varint(), savedAt: r.f64(), nextId: r.varint() };
  const kinds: DeclaredKind[] = [];
  const nKinds = r.varint();
  for (let i = 0; i < nKinds; i++) {
    const name = r.string();
    const n = r.varint();
    const fields: DeclaredKind["fields"] = [];
    for (let j = 0; j < n; j++) fields.push({ name: r.string(), type: r.string() as FieldType });
    kinds.push({ name, fields });
  }
  if (kinds.length < 2) throw new ProtocolError("room state has no shared or private kind");
  return { format, header, kinds };
}

function decode(base: Uint8Array, log: readonly Uint8Array[]): { data: RoomState; declared: DeclaredKind[] } {
  const r = new Reader(base);
  const head = readHead(r);
  const format = head.format;
  const data: RoomState = {
    ...head.header,
    state: {},
    private: {},
    privateSeen: {},
    entities: [],
    stepper: undefined,
    bans: [],
    mutes: [],
  };
  const kinds: Kind[] = head.kinds.map((k) => entity(k.name, Object.fromEntries(k.fields.map((f) => [f.name, f.type]))));
  const schema = new Schema(kinds[0]!, kinds[1]!, kinds.slice(2));
  const readValues = (k: Kind) => Object.fromEntries(k.fields.map((f) => [f.name, readValue(r, f.type)]));
  data.state = readValues(kinds[0]!);
  const nPriv = r.varint();
  for (let i = 0; i < nPriv; i++) {
    const player = r.string();
    data.privateSeen[player] = r.f64();
    data.private[player] = readValues(kinds[1]!);
  }
  const byId = new Map<number, { id: number; kind: string; values: Record<string, unknown>; index: number; owner: string }>();
  const nEnt = r.varint();
  for (let i = 0; i < nEnt; i++) {
    const index = r.varint();
    const id = r.varint();
    const owner = r.string();
    const k = schema.kind(index);
    byId.set(id, { id, kind: k.name, values: readValues(k), index, owner });
  }
  const stepperKind = r.u8();
  if (stepperKind === STEPPER_BYTES) data.stepper = r.bytes().slice();
  else if (stepperKind === STEPPER_JSON) data.stepper = JSON.parse(r.string());
  else if (stepperKind !== STEPPER_NONE) throw new ProtocolError(`unknown stepper state kind ${stepperKind}`);
  const bans = new Map<string, RoomBan>();
  if (format >= FORMAT_3) {
    const n = r.varint();
    for (let i = 0; i < n; i++) {
      const b = readBan(r);
      bans.set(b.player, b);
    }
  }
  const mutes = new Map<string, RoomMute>();
  if (format >= FORMAT_4) {
    const n = r.varint();
    for (let i = 0; i < n; i++) {
      const m = readMute(r);
      mutes.set(m.player, m);
    }
  }
  const bots = new Map<string, BotRecord>();
  let nextBot = 1;
  if (format >= FORMAT_5) {
    nextBot = r.varint();
    const n = r.varint();
    for (let i = 0; i < n; i++) {
      const b = readBot(r);
      bots.set(b.player, b);
    }
  }
  let alarm = format >= FORMAT_6 ? r.f64() : 0;
  let fill: FillLevel | undefined;
  let slept = format === FORMAT_7;
  if (format >= FORMAT_8) {
    fill = { players: r.varint(), behaviour: r.string() };
    if (format >= FORMAT && fill.players === 0) fill = undefined;
    slept = r.u8() === 1;
  }
  if (slept) {
    const presence: Slept["presence"] = [];
    const nPresence = r.varint();
    for (let i = 0; i < nPresence; i++) presence.push({ player: r.string(), name: r.string(), status: JSON.parse(r.string()) });
    const connections: Slept["connections"] = [];
    const nConn = r.varint();
    for (let i = 0; i < nConn; i++) {
      connections.push({ player: r.string(), id: r.varint(), meta: JSON.parse(r.string()), protocol: r.varint(), data: JSON.parse(r.string()) as Record<string, any> });
    }
    data.slept = { presence, connections };
  }
  const alarms = new Map<string, number>();
  if (format >= FORMAT) {
    const n = r.varint();
    for (let i = 0; i < n; i++) alarms.set(r.string(), r.f64());
  }
  r.end();

  const present = new Set<string>();
  for (const batch of log) {
    const b = new Reader(batch);
    data.savedAt = b.f64();
    data.tick = b.varint();
    data.nextId = b.varint();
    while (b.remaining > 0) {
      const scope = b.u8();
      if (scope === SCOPE_BAN) {
        const ban = readBan(b);
        bans.set(ban.player, ban);
        continue;
      }
      if (scope === SCOPE_UNBAN) {
        bans.delete(b.string());
        continue;
      }
      if (scope === SCOPE_MUTE) {
        const m = readMute(b);
        mutes.set(m.player, m);
        continue;
      }
      if (scope === SCOPE_UNMUTE) {
        mutes.delete(b.string());
        continue;
      }
      if (scope === SCOPE_BOT) {
        const bot = readBot(b);
        bots.set(bot.player, bot);
        nextBot = Math.max(nextBot, botNumber(bot.player) + 1);
        continue;
      }
      if (scope === SCOPE_ALARM) {
        alarm = b.f64();
        continue;
      }
      if (scope === SCOPE_NAMED_ALARM) {
        const name = b.string();
        const at = b.f64();
        if (at === 0) alarms.delete(name);
        else alarms.set(name, at);
        continue;
      }
      if (scope === SCOPE_FILL) {
        const players = b.varint();
        const behaviour = b.string();
        fill = players === 0 ? undefined : { players, behaviour };
        continue;
      }
      if (scope === SCOPE_UNBOT) {
        const player = b.string();
        bots.delete(player);
        nextBot = Math.max(nextBot, botNumber(player) + 1);
        continue;
      }
      if (scope === SCOPE_ROOM) {
        const at = b.offset;
        if (b.u8() === OP_CHANGE && b.varint() === PRIVATE_ID) {
          const body = new Reader(b.bytes());
          const started = body.u8() === PRESENCE_STARTED;
          const player = body.string();
          if (started) present.add(player);
          else present.delete(player);
          continue;
        }
        b.offset = at;
      }
      const player = scope === SCOPE_PRIVATE ? b.string() : undefined;
      const op = readOp(b, schema, (id) => (player !== undefined ? 1 : id === SHARED_ID ? 0 : byId.get(id)?.index));
      // The log never holds events, spawns or held inputs, which go only to connections.
      if (!op || op.op === "event" || op.op === "spawn" || op.op === "held") continue;
      if (op.op === "enter") {
        const k = schema.kind(op.kind);
        const values = Object.fromEntries(k.fields.map((f, i) => [f.name, op.values[i]]));
        byId.set(op.id, { id: op.id, kind: k.name, values, index: op.kind, owner: op.owner });
      } else if (op.op === "leave") {
        byId.delete(op.id);
      } else if (op.op === "owner") {
        const e = byId.get(op.id);
        if (!e) throw new ProtocolError(`room state log changes the owner of entity ${op.id}, which doesn't exist`);
        e.owner = op.owner;
      } else {
        let target: Record<string, unknown> | undefined;
        let k: Kind;
        if (player !== undefined && op.id === PRIVATE_ID) {
          target = data.private[player] ??= Object.fromEntries(kinds[1]!.fields.map((f) => [f.name, defaultValue(f)]));
          k = kinds[1]!;
        } else if (op.id === SHARED_ID) {
          target = data.state;
          k = kinds[0]!;
        } else {
          const e = byId.get(op.id);
          if (!e) throw new ProtocolError(`room state log changes entity ${op.id}, which doesn't exist`);
          target = e.values;
          k = schema.kind(e.index);
        }
        for (const c of op.changes) {
          const name = k.fields[c.field]!.name;
          target[name] = "patches" in c ? applyPatches(target[name] as Uint8Array, c.patches) : c.value;
        }
      }
    }
  }
  data.bans = [...bans.values()];
  data.mutes = [...mutes.values()];
  data.bots = [...bots.values()];
  data.nextBot = nextBot;
  if (alarm !== 0) data.alarm = alarm;
  if (alarms.size > 0) data.alarms = Object.fromEntries(alarms);
  if (fill) data.fill = fill;
  if (present.size > 0) data.present = [...present];
  data.entities = [...byId.values()].map(({ id, kind, values, owner }) => (owner === "" ? { id, kind, values } : { id, kind, values, owner }));
  return { data, declared: head.kinds };
}

/** Runs the up migrations from `data.version` to `version`. */
export function migrate(data: RoomState, version: number, migrations: Readonly<Record<number, Migration>>): RoomState {
  if (data.version > version) {
    throw new Error(`room state is at version ${data.version}, newer than this build's version ${version}`);
  }
  while (data.version < version) {
    const to = data.version + 1;
    const up = migrations[to];
    if (!up) throw new Error(`room state is at version ${data.version} and this build has no migration to version ${to}`);
    // Bans, mutes, the bot counter, the alarms and who was in the room are the runtime's, not the
    // game's, so a migration can't drop them.
    data = { ...up(data), version: to, bans: data.bans, mutes: data.mutes, nextBot: data.nextBot, alarm: data.alarm, alarms: data.alarms, slept: data.slept, present: data.present };
  }
  return data;
}
