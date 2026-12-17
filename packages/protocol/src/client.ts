import { ProtocolError, Reader, Writer } from "./bytes.js";
import { type Kind, readValue, writeValue } from "./entity.js";
import type { LobbyState } from "./lobby.js";

/**
 * The newest client protocol this SDK speaks. A connection speaks the lowest of its client's,
 * the router's and its room's, which `welcome` names.
 */
export const PROTOCOL_VERSION = 11;
/** The oldest client protocol a router or room accepts; a client of an older one gets 4000. */
export const MIN_PROTOCOL_VERSION = 10;
/** The client protocol whose state updates may carry `spawn` ops; a room sends them to no older connection. */
export const SPAWN_PROTOCOL = 10;
/**
 * The client protocol whose `write` ends with the update number its client last applied, which
 * a room compares with each entity's last change of owner to drop stale writes.
 */
export const OWNER_UPDATE_PROTOCOL = 10;
/** The client protocol whose messages may name an entity with FLAG_ENTITY; a native room routes none to or from an older connection. */
export const ENTITY_MESSAGE_PROTOCOL = 10;
/**
 * The client protocol whose `welcome` ends with the server's wall clock. It goes by the version the
 * client's hello names, since the router or local server writes the welcome, not the room.
 */
export const WELCOME_TIME_PROTOCOL = 11;

/** The most other room types a hello may offer. */
export const MAX_ALSO = 64;

/** Payload flag: the payload is UTF-8 JSON rather than raw bytes. */
export const FLAG_JSON = 1;
/** Client message flag: recipients' player IDs follow the flags; only native rooms take it. */
export const FLAG_TO = 2;
/**
 * Client message flag on `message`, `unreliable` and `call`: the view tick the client sent it at
 * follows the flags, as a varint and a u8 fraction.
 */
export const FLAG_VIEW = 4;
/** Server message flag: the sender's player ID follows the flags, empty for the server API. */
export const FLAG_FROM = 2;
/**
 * Message flag, from client protocol 10: on a client's `message` or `unreliable` to a native room,
 * the entity whose owner it goes to follows the flags and view tick, as a varint, and FLAG_TO
 * can't be set; on a room's, the entity follows the sender's player ID.
 */
export const FLAG_ENTITY = 8;
/** The most players a `message` or `unreliable` with FLAG_TO lists. */
export const MAX_RECIPIENTS = 16;

/** The most players a `peers` message lists in each set. */
export const MAX_PEERS = 256;

/** The most entities one `write` message may change. */
export const MAX_WRITES = 1024;

/** An owner write to one entity: field changes as encodeChanges writes them. */
export interface Write {
  id: number;
  changes: Uint8Array;
}

/**
 * An input for room tick `tick`. `view` is the time, in ticks to 1/256 of a tick, of the room
 * state the player was looking at when it sent it, behind `tick` by the round trip and
 * interpolation delay, for lag compensation. `reckon`, in [0, 1), is how far past `tick - 1` the
 * client last drew reckoned entities, in the same 256ths.
 */
export interface Input {
  seq: number;
  tick: number;
  view: number;
  reckon: number;
  payload: Uint8Array;
}

/** An input of a schema with a declared input kind: its fields' values, in the kind's order. */
export interface TypedInput {
  seq: number;
  tick: number;
  view: number;
  reckon: number;
  values: unknown[];
}

/** The most inputs one `input` or `typedInput` message may carry. */
export const MAX_INPUTS = 64;
/** How many ticks ahead of the room an input may be for; the room drops later ones. */
export const INPUT_WINDOW = 32;

export type ClientMessage =
  /**
   * `resume` is the generation of the room state the client holds, or 0.
   * `roomType` is the room type the client expects; absent or empty for the build's `default`.
   */
  | {
      type: "hello";
      version: number;
      project: string;
      room: string;
      token: string;
      schemaHash: bigint;
      resume?: number;
      roomType?: string;
      /**
       * Other room types the client takes, each with its schema's hash, from a client given
       * several schemas. Its `welcome` then names the room's type.
       */
      also?: { roomType: string; schemaHash: bigint }[];
    }
  /**
   * `to`, the players a native room sends it to, is encoded with FLAG_TO, `view`, the view tick
   * it was sent at, with FLAG_VIEW, and `entity`, whose owner a native room sends it to, with
   * FLAG_ENTITY; the encoder sets the flags.
   */
  | { type: "message"; flags: number; view?: number; to?: string[]; entity?: number; payload: Uint8Array }
  | { type: "unreliable"; flags: number; view?: number; to?: string[]; entity?: number; payload: Uint8Array }
  | { type: "input"; inputs: Input[] }
  /**
   * Inputs with consecutive sequence numbers and rising ticks, encoded with the schema's input
   * kind; only a client whose schema declares one sends it.
   */
  | { type: "typedInput"; inputs: TypedInput[] }
  /** `rtt` is the client's lowest recent round trip in milliseconds, 0 before its first. */
  | { type: "ping"; clientTime: number; rtt: number }
  /**
   * `seq` numbers the connection's write messages from 1; the client SDK always sends it.
   * `update`, from protocol 10, is the update number of the last whole state update the client
   * applied, which a room compares with each entity's last change of owner; it needs `seq`.
   */
  | { type: "write"; writes: Write[]; seq?: number; update?: number }
  /**
   * A call to the room's `calls` handler `name`; the room answers with a reply or error of the
   * same ID. `view` is encoded with FLAG_VIEW, as on a message.
   */
  | { type: "call"; id: number; name: string; flags: number; view?: number; payload: Uint8Array }
  /**
   * The first message of a connection that resumes: the update number of the last whole state
   * update the client applied, and the IDs of the entities it holds, besides 0 and 1.
   */
  | { type: "resume"; update: number; ids: number[] };

export type ServerMessage =
  | {
      type: "welcome";
      connection: number;
      player: string;
      guestToken: string;
      generation: number;
      tickRate: number;
      tick: number;
      /** The client protocol the connection speaks. */
      version: number;
      /**
       * The server's wall clock when it sent the welcome, standing in for the room's as in a
       * sleeping room's pong. Only to a client whose hello names WELCOME_TIME_PROTOCOL or later.
       */
      serverTime?: number;
      /**
       * The room's type, "" for the default, sent only to a client whose hello offered several,
       * since an older client can't read past `version`. It follows `serverTime`, so a client of
       * protocol 10 that offered several reads it straight after `version`.
       */
      roomType?: string;
    }
  /**
   * `from`, the sender's player ID in a native room, is encoded with FLAG_FROM, and `entity`, the
   * entity an entity message is to, with FLAG_ENTITY; the encoder sets both flags.
   */
  | { type: "message"; flags: number; from?: string; entity?: number; payload: Uint8Array }
  | { type: "unreliable"; flags: number; from?: string; entity?: number; payload: Uint8Array }
  | { type: "state"; part: Uint8Array }
  /** `serverTime` is the room's wall clock, `room.now()`, when it answered. */
  | { type: "pong"; clientTime: number; tick: number; serverTime: number }
  | { type: "status"; status: "waking" | "active" }
  | { type: "voice"; url: string; token: string }
  | { type: "ack"; tick: number; seq: number }
  /**
   * The last write message of this connection's the room applied, sent before the
   * state update whose corrections saw it.
   */
  | { type: "wrote"; seq: number }
  /** Who this connection's player hears, and who hears it, by player ID; sent when either changes. */
  | { type: "peers"; speakers: string[]; listeners: string[] }
  | { type: "reply"; id: number; flags: number; payload: Uint8Array }
  | { type: "error"; id: number; message: string }
  /**
   * The router moved this player into room `room` of `roomType`, "" for the
   * `default` type, and holds its seat there. `stay` keeps the connection to this room too.
   */
  | { type: "handoff"; room: string; roomType: string; stay: boolean }
  /** The leader of a native room, or "" for none. */
  | { type: "leader"; player: string }
  /** A lobby's state, sent after the first state update and whenever it changes. */
  | { type: "lobby"; lobby: LobbyState }
  /**
   * The room went to sleep and the router holds the connection. What the client
   * sends meanwhile reaches the room after it wakes, which a `welcome` says.
   */
  | { type: "sleeping" }
  /**
   * The room runs in another region, whose routers answer at `connect`, such as
   * `https://usw.rooms.irt.io`. The client reconnects there to the same path.
   */
  | { type: "moved"; connect: string };

/** Each client message's type byte, the first byte of the message. */
export const CLIENT_MESSAGE_TYPES = { hello: 1, message: 2, unreliable: 3, input: 4, ping: 5, write: 6, call: 7, typedInput: 8, resume: 9 } as const;

/** The most entity IDs a `resume` lists: the most a connection sees, with presence. */
export const MAX_RESUME_IDS = 16_384 + 1024;
/** Each server message's type byte, the first byte of the message. */
export const SERVER_MESSAGE_TYPES = { welcome: 1, message: 2, unreliable: 3, state: 4, pong: 5, status: 6, voice: 7, ack: 8, peers: 9, reply: 10, error: 11, handoff: 12, leader: 13, lobby: 14, sleeping: 15, moved: 16, wrote: 17 } as const;

/** Encodes a client message; a `typedInput` needs the schema's input kind. */
export function encodeClient(m: ClientMessage, input?: Kind): Uint8Array {
  const w = new Writer();
  w.u8(CLIENT_MESSAGE_TYPES[m.type]);
  switch (m.type) {
    case "hello":
      w.varint(m.version).string(m.project).string(m.room).string(m.token);
      w.u64(m.schemaHash);
      // The type follows the generation, so a hello with a type always has one, and the types
      // it also takes follow the type.
      if (m.also?.length) {
        w.varint(m.resume ?? 0).string(m.roomType ?? "").varint(m.also.length);
        for (const a of m.also) w.string(a.roomType).u64(a.schemaHash);
      } else if (m.roomType) w.varint(m.resume ?? 0).string(m.roomType);
      else if (m.resume) w.varint(m.resume);
      break;
    case "message":
    case "unreliable": {
      if (m.to && m.entity !== undefined) throw new Error("a message goes to players or to an entity's owner, not both");
      let flags = m.flags & ~(FLAG_TO | FLAG_VIEW | FLAG_ENTITY);
      if (m.to) flags |= FLAG_TO;
      if (m.view !== undefined) flags |= FLAG_VIEW;
      if (m.entity !== undefined) flags |= FLAG_ENTITY;
      w.u8(flags);
      if (m.view !== undefined) writeTicks(w, m.view);
      if (m.entity !== undefined) w.varint(m.entity);
      if (m.to) {
        w.varint(m.to.length);
        for (const p of m.to) w.string(p);
      }
      w.raw(m.payload);
      break;
    }
    case "input":
      w.varint(m.inputs.length);
      for (const i of m.inputs) writeTicks(w.varint(i.seq).varint(i.tick), i.view).u8(fraction(i.reckon)).bytes(i.payload);
      break;
    case "ping":
      w.f64(m.clientTime).f64(m.rtt);
      break;
    case "write":
      w.varint(m.writes.length);
      for (const x of m.writes) w.varint(x.id).bytes(x.changes);
      if (m.update !== undefined && m.seq === undefined) throw new Error("a write's update number follows its sequence number");
      if (m.seq !== undefined) w.varint(m.seq);
      if (m.update !== undefined) w.varint(m.update);
      break;
    case "call":
      w.varint(m.id).string(m.name);
      if (m.view === undefined) w.u8(m.flags & ~FLAG_VIEW);
      else writeTicks(w.u8(m.flags | FLAG_VIEW), m.view);
      w.raw(m.payload);
      break;
    case "typedInput":
      if (!input) throw new Error("a typedInput message needs the schema's input kind");
      encodeTypedInputs(w, input, m.inputs);
      break;
    case "resume": {
      w.varint(m.update).varint(m.ids.length);
      let last = 0;
      for (const id of m.ids) {
        w.varint(id - last);
        last = id;
      }
      break;
    }
  }
  return w.finish();
}

// A time in ticks as its whole tick, a varint, and its fraction in 256ths, a u8.
function writeTicks(w: Writer, ticks: number): Writer {
  return w.varint(Math.floor(ticks)).u8(fraction(ticks));
}

function readTicks(r: Reader): number {
  return r.varint() + r.u8() / 256;
}

function fraction(x: number): number {
  return Math.floor((x - Math.floor(x)) * 256);
}

// The first input's sequence number, tick and whole view tick, then for each later one its tick
// less the previous one's and its whole view tick's change as a zigzag varint; sequence numbers
// are consecutive. Each input's header is followed by its view tick's fraction and its reckon
// fraction, as u8s, then its fields, encoded as in an enter.
function encodeTypedInputs(w: Writer, kind: Kind, inputs: readonly TypedInput[]): void {
  w.varint(inputs.length);
  inputs.forEach((i, n) => {
    const prev = inputs[n - 1];
    if (!prev) w.varint(i.seq).varint(i.tick).varint(Math.floor(i.view));
    else {
      if (i.seq !== prev.seq + 1 || i.tick <= prev.tick) throw new Error("typed inputs need consecutive sequence numbers and rising ticks");
      const dv = Math.floor(i.view) - Math.floor(prev.view);
      w.varint(i.tick - prev.tick).varint(dv < 0 ? -2 * dv - 1 : 2 * dv);
    }
    w.u8(fraction(i.view)).u8(fraction(i.reckon));
    kind.fields.forEach((f, j) => writeValue(w, f.type, i.values[j]));
  });
}

function decodeTypedInputs(r: Reader, kind: Kind): TypedInput[] {
  const n = r.varint();
  if (n > MAX_INPUTS) throw new ProtocolError("too many inputs");
  const inputs: TypedInput[] = [];
  let whole = 0;
  for (let k = 0; k < n; k++) {
    const prev = inputs[k - 1];
    let seq: number, tick: number;
    if (!prev) {
      seq = r.varint();
      tick = r.varint();
      whole = r.varint();
    } else {
      const dt = r.varint();
      const z = r.varint();
      if (dt === 0) throw new ProtocolError("typed input ticks must rise");
      seq = prev.seq + 1;
      tick = prev.tick + dt;
      whole += z % 2 === 1 ? -(z + 1) / 2 : z / 2;
      if (whole < 0) throw new ProtocolError("negative view tick");
    }
    const view = whole + r.u8() / 256;
    const reckon = r.u8() / 256;
    const values = kind.fields.map((f) => readValue(r, f.type));
    inputs.push({ seq, tick, view, reckon, values });
  }
  return inputs;
}

/** Decodes a client message; a `typedInput` needs the schema's input kind, and is rejected without one. */
export function decodeClient(buf: Uint8Array, input?: Kind): ClientMessage {
  const r = new Reader(buf);
  const type = r.u8();
  let m: ClientMessage;
  switch (type) {
    case 1:
      {
        const version = r.varint();
        const [project, room, token] = [r.string(), r.string(), r.string()];
        m = { type: "hello", version, project, room, token, schemaHash: r.u64() };
      }
      if (r.remaining > 0) m.resume = r.varint();
      if (r.remaining > 0) {
        const roomType = r.string();
        if (roomType) m.roomType = roomType;
      }
      if (r.remaining > 0) {
        const n = r.varint();
        if (n > MAX_ALSO) throw new ProtocolError(`a hello offers ${n} room types; the most is ${MAX_ALSO}`);
        const also: { roomType: string; schemaHash: bigint }[] = [];
        for (let i = 0; i < n; i++) also.push({ roomType: r.string(), schemaHash: r.u64() });
        if (also.length > 0) m.also = also;
      }
      break;
    case 2:
    case 3: {
      const flags = r.u8();
      const kind = type === 2 ? "message" : "unreliable";
      const view = flags & FLAG_VIEW ? readTicks(r) : undefined;
      if (flags & FLAG_ENTITY && flags & FLAG_TO) throw new ProtocolError("a message with FLAG_ENTITY can't have FLAG_TO");
      const entity = flags & FLAG_ENTITY ? r.varint() : undefined;
      let to: string[] | undefined;
      if (flags & FLAG_TO) {
        const n = r.varint();
        if (n > MAX_RECIPIENTS) throw new ProtocolError(`a message lists ${n} players; the limit is ${MAX_RECIPIENTS}`);
        if (n === 0) throw new ProtocolError("a message with FLAG_TO lists no players");
        to = Array.from({ length: n }, () => r.string());
      }
      return {
        type: kind,
        flags: flags & ~(FLAG_TO | FLAG_VIEW | FLAG_ENTITY),
        ...(view !== undefined && { view }),
        ...(to && { to }),
        ...(entity !== undefined && { entity }),
        payload: r.rest(),
      };
    }
    case 4: {
      const n = r.varint();
      if (n > MAX_INPUTS) throw new ProtocolError("too many inputs");
      const inputs: Input[] = [];
      for (let i = 0; i < n; i++) inputs.push({ seq: r.varint(), tick: r.varint(), view: readTicks(r), reckon: r.u8() / 256, payload: r.bytes() });
      m = { type: "input", inputs };
      break;
    }
    case 5:
      m = { type: "ping", clientTime: r.f64(), rtt: r.f64() };
      break;
    case 6: {
      const n = r.varint();
      if (n > MAX_WRITES) throw new ProtocolError("too many writes");
      const writes: Write[] = [];
      for (let i = 0; i < n; i++) writes.push({ id: r.varint(), changes: r.bytes().slice() });
      m = { type: "write", writes };
      if (r.remaining > 0) m.seq = r.varint();
      if (r.remaining > 0) m.update = r.varint();
      break;
    }
    case 7: {
      const id = r.varint();
      const name = r.string();
      const flags = r.u8();
      if (!(flags & FLAG_VIEW)) return { type: "call", id, name, flags, payload: r.rest() };
      const view = readTicks(r);
      return { type: "call", id, name, flags: flags & ~FLAG_VIEW, view, payload: r.rest() };
    }
    case 8:
      if (!input) throw new ProtocolError("typed inputs for a schema that declares no input kind");
      m = { type: "typedInput", inputs: decodeTypedInputs(r, input) };
      break;
    case 9: {
      const update = r.varint();
      const n = r.varint();
      if (n > MAX_RESUME_IDS) throw new ProtocolError("too many entity IDs to resume");
      const ids: number[] = [];
      let last = 0;
      for (let i = 0; i < n; i++) {
        const gap = r.varint();
        if (i > 0 && gap === 0) throw new ProtocolError("resume IDs must rise");
        ids.push((last += gap));
      }
      m = { type: "resume", update, ids };
      break;
    }
    default:
      throw new ProtocolError(`unknown client message type ${type}`);
  }
  r.end();
  return m;
}

export function encodeServer(m: ServerMessage): Uint8Array {
  const w = new Writer();
  w.u8(SERVER_MESSAGE_TYPES[m.type]);
  switch (m.type) {
    case "welcome":
      w.varint(m.connection).string(m.player).string(m.guestToken).varint(m.generation).u16(m.tickRate).varint(m.tick);
      w.varint(m.version);
      if (m.serverTime !== undefined) w.f64(m.serverTime);
      if (m.roomType !== undefined) w.string(m.roomType);
      break;
    case "message":
    case "unreliable":
      if (m.entity !== undefined && m.from === undefined) throw new Error("an entity message names its sender");
      if (m.from === undefined) w.u8(m.flags & ~(FLAG_FROM | FLAG_ENTITY));
      else if (m.entity === undefined) w.u8((m.flags | FLAG_FROM) & ~FLAG_ENTITY).string(m.from);
      else w.u8(m.flags | FLAG_FROM | FLAG_ENTITY).string(m.from).varint(m.entity);
      w.raw(m.payload);
      break;
    case "state":
      w.raw(m.part);
      break;
    case "pong":
      w.f64(m.clientTime).varint(m.tick).f64(m.serverTime);
      break;
    case "status":
      w.u8(m.status === "waking" ? 0 : 1);
      break;
    case "voice":
      w.string(m.url).string(m.token);
      break;
    case "ack":
      w.varint(m.tick).varint(m.seq);
      break;
    case "wrote":
      w.varint(m.seq);
      break;
    case "peers":
      w.varint(m.speakers.length);
      for (const p of m.speakers) w.string(p);
      w.varint(m.listeners.length);
      for (const p of m.listeners) w.string(p);
      break;
    case "reply":
      w.varint(m.id).u8(m.flags).raw(m.payload);
      break;
    case "error":
      w.varint(m.id).string(m.message);
      break;
    case "leader":
      w.string(m.player);
      break;
    case "handoff":
      w.string(m.room).string(m.roomType).u8(m.stay ? 1 : 0);
      break;
    case "lobby":
      w.string(JSON.stringify(m.lobby));
      break;
    case "sleeping":
      break;
    case "moved":
      w.string(m.connect);
      break;
  }
  return w.finish();
}

export function decodeServer(buf: Uint8Array): ServerMessage {
  const r = new Reader(buf);
  const type = r.u8();
  let m: ServerMessage;
  switch (type) {
    case 1:
      m = {
        type: "welcome",
        connection: r.varint(),
        player: r.string(),
        guestToken: r.string(),
        generation: r.varint(),
        tickRate: r.u16(),
        tick: r.varint(),
        version: r.varint(),
      };
      if (r.remaining > 0) m.serverTime = r.f64();
      if (r.remaining > 0) m.roomType = r.string();
      break;
    case 2:
    case 3: {
      const flags = r.u8();
      const kind = type === 2 ? "message" : "unreliable";
      if (!(flags & FLAG_FROM)) return { type: kind, flags, payload: r.rest() };
      const from = r.string();
      if (!(flags & FLAG_ENTITY)) return { type: kind, flags: flags & ~FLAG_FROM, from, payload: r.rest() };
      const entity = r.varint();
      return { type: kind, flags: flags & ~(FLAG_FROM | FLAG_ENTITY), from, entity, payload: r.rest() };
    }
    case 4:
      return { type: "state", part: r.rest() };
    case 5:
      m = { type: "pong", clientTime: r.f64(), tick: r.varint(), serverTime: r.f64() };
      break;
    case 6: {
      const s = r.u8();
      if (s > 1) throw new ProtocolError(`unknown status ${s}`);
      m = { type: "status", status: s === 0 ? "waking" : "active" };
      break;
    }
    case 7:
      m = { type: "voice", url: r.string(), token: r.string() };
      break;
    case 8:
      m = { type: "ack", tick: r.varint(), seq: r.varint() };
      break;
    case 9: {
      const list = () => {
        const n = r.varint();
        if (n > MAX_PEERS) throw new ProtocolError("too many voice peers");
        return Array.from({ length: n }, () => r.string());
      };
      m = { type: "peers", speakers: list(), listeners: list() };
      break;
    }
    case 10:
      return { type: "reply", id: r.varint(), flags: r.u8(), payload: r.rest() };
    case 11:
      m = { type: "error", id: r.varint(), message: r.string() };
      break;
    case 12:
      m = { type: "handoff", room: r.string(), roomType: r.string(), stay: r.u8() === 1 };
      break;
    case 13:
      m = { type: "leader", player: r.string() };
      break;
    case 14:
      m = { type: "lobby", lobby: decodeLobby(r.string()) };
      break;
    case 15:
      m = { type: "sleeping" };
      break;
    case 16:
      m = { type: "moved", connect: r.string() };
      break;
    case 17:
      m = { type: "wrote", seq: r.varint() };
      break;
    default:
      throw new ProtocolError(`unknown server message type ${type}`);
  }
  r.end();
  return m;
}

function decodeLobby(json: string): LobbyState {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    throw new ProtocolError("a lobby message that isn't JSON");
  }
  const l = v as LobbyState;
  if (typeof l !== "object" || l === null || typeof l.phase !== "string" || !Array.isArray(l.ready) || typeof l.min !== "number" || typeof l.max !== "number") {
    throw new ProtocolError("a lobby message without phase, ready, min and max");
  }
  return { phase: l.phase, ready: l.ready.filter((p) => typeof p === "string"), startsAt: typeof l.startsAt === "number" ? l.startsAt : null, min: l.min, max: l.max, failed: l.failed ?? null };
}

/** Close codes shared by the router, rooms and the client SDK. */
export const CloseCode = {
  VersionUnsupported: 4000,
  TokenInvalid: 4001,
  RoomNotFound: 4002,
  RoomFull: 4003,
  SchemaMismatch: 4004,
  LimitExceeded: 4005,
  Kicked: 4006,
  RoomStopped: 4007,
  RoomMoved: 4008,
  SpendingLimit: 4009,
  WakeTimeout: 4010,
  /** The room hibernated by its own request; the client doesn't reconnect by itself. */
  RoomHibernated: 4011,
  /** The same player connected again elsewhere; the older connection doesn't reconnect. */
  Superseded: 4012,
  /** The player is banned from the project. */
  Banned: 4013,
  /** The room banned the player, with `room.ban`; the reason is the room's. */
  RoomBanned: 4014,
  /** The room's type isn't the one the client expects, or the live build has no such type, or the project has no live build; reloading doesn't help. */
  RoomTypeMismatch: 4015,
  /** The project's account runs on free usage and is at one of its limits, which the reason names; the client doesn't reconnect by itself. */
  FreeUsage: 4016,
} as const;

/** Whether the client SDK should reconnect after this close code, and how soon. */
export function reconnectAfter(code: number): "now" | "backoff" | "never" {
  switch (code) {
    case CloseCode.RoomMoved:
      return "now";
    case CloseCode.LimitExceeded:
    case CloseCode.WakeTimeout:
      return "backoff";
    case CloseCode.RoomHibernated:
    case CloseCode.Superseded:
    case CloseCode.Banned:
    case CloseCode.RoomBanned:
    case CloseCode.RoomTypeMismatch:
    case CloseCode.FreeUsage:
      return "never";
    default:
      return code >= 4000 && code <= 4099 ? "never" : "backoff";
  }
}
