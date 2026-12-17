//! The client protocol as `packages/protocol/src/client.ts` and `state.ts` encode it.

use std::io::Write as _;

use bytes::Bytes;
use flate2::Compression;
use flate2::write::DeflateEncoder;
use irt_room_link::{Reader, Writer, encode_with};
use serde_json::value::RawValue;

use crate::schema::{Kind, Value};

/// The client protocol native rooms speak.
pub const CLIENT_PROTOCOL: u64 = 10;
/// The oldest client protocol native rooms take.
pub const MIN_CLIENT_PROTOCOL: u64 = 10;

pub const FLAG_JSON: u8 = 1;
/// On a client's `message`: a list of recipients follows the flags.
pub const FLAG_TO: u8 = 2;
/// On a room's `message`: the sender's player ID follows the flags.
pub const FLAG_FROM: u8 = 2;
/// On a client's `message`, `unreliable` and `call`: the view tick follows the flags, which a
/// native room has no use for.
pub const FLAG_VIEW: u8 = 4;
/// On a client's `message`: the ID of the entity whose owner it goes to follows the view tick.
/// On a room's: the entity follows the sender's player ID.
pub const FLAG_ENTITY: u8 = 8;

/// The most players a `FLAG_TO` message lists.
pub const MAX_RECIPIENTS: u64 = 16;
const MAX_WRITES: u64 = 1024;
const MAX_RESUME_IDS: u64 = 16_384 + 1024;

pub const PART_END: u8 = 1;
pub const PART_RESET: u8 = 2;
pub const PART_DEFLATE: u8 = 4;
pub const PART_RESUME: u8 = 8;
pub const MAX_PART: usize = 60 * 1024;
const DEFLATE_FROM: usize = 1024;

pub const OP_ENTER: u8 = 1;
pub const OP_CHANGE: u8 = 2;
pub const OP_LEAVE: u8 = 3;
pub const OP_OWNER: u8 = 4;
pub const OP_CORRECT: u8 = 5;

pub const SHARED_ID: u64 = 0;
pub const PRIVATE_ID: u64 = 1;
pub const FIRST_ENTITY_ID: u64 = 2;

/// Kind indexes of the shared and private state; presence follows the room's entity kinds.
pub const SHARED_KIND: u64 = 0;
pub const PRIVATE_KIND: u64 = 1;
/// Presence's kind index in the empty schema.
pub const PRESENCE_KIND: u64 = 2;

/// Fields of `irt_presence`, in its declared order.
pub const PLAYER_FIELD: u64 = 0;
pub const NAME_FIELD: u64 = 1;
pub const STATUS_FIELD: u64 = 2;
pub const CONNECTED_FIELD: u64 = 3;

// What `Schema` in entity.ts hashes for `defineSchema({})`.
const EMPTY_SCHEMA: &str =
    "state{};private{};irt_presence{player:string,name:string,status:json!,connected:bool}";

/// The schema hash of `defineSchema({})`, which clients of a native room without a schema
/// must send.
pub const EMPTY_SCHEMA_HASH: u64 = fnv1a(EMPTY_SCHEMA.as_bytes());

/// A schema's hash: FNV-1a 64 over its description, as `Schema` in entity.ts computes it.
pub(crate) const fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut i = 0;
    while i < bytes.len() {
        h ^= bytes[i] as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
        i += 1;
    }
    h
}

/// The 32-bit FNV-1a hash that builds made before the 64-bit hash declare, and that their
/// clients send.
pub(crate) const fn legacy_fnv1a(bytes: &[u8]) -> u32 {
    let mut h: u32 = 0x811c_9dc5;
    let mut i = 0;
    while i < bytes.len() {
        h ^= bytes[i] as u32;
        h = h.wrapping_mul(0x0100_0193);
        i += 1;
    }
    h
}

/// A client message the room can't take, and why; the client is kicked with 4006.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct Malformed(pub &'static str);

impl From<irt_room_link::DecodeError> for Malformed {
    fn from(_: irt_room_link::DecodeError) -> Malformed {
        Malformed("malformed message")
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ClientMessage {
    Message {
        unreliable: bool,
        json: bool,
        /// The listed recipients with `FLAG_TO`, else None for every other connection.
        to: Option<Vec<String>>,
        /// With `FLAG_ENTITY`, the entity whose owner it goes to; never with `to`.
        entity: Option<u64>,
        payload: Bytes,
    },
    Ping {
        client_time: f64,
    },
    /// `seq` numbers the connection's write messages, from protocol 9, and `update` is the last
    /// state update the client applied, from protocol 10.
    Write {
        writes: Vec<EntityWrite>,
        seq: Option<u64>,
        update: Option<u64>,
    },
    Call {
        id: u64,
        name: String,
        json: bool,
        payload: Bytes,
    },
    /// `update` is the last state update the client applied.
    Resume {
        update: u64,
        ids: Vec<u64>,
    },
}

/// An owner write to one entity: its field changes as `encodeChanges` writes them.
#[derive(Debug, Clone, PartialEq)]
pub struct EntityWrite {
    pub id: u64,
    pub changes: Bytes,
}

/// Decodes a client message as `decodeClient` does, refusing the types a native room doesn't
/// take.
pub fn decode_client(payload: Bytes) -> Result<ClientMessage, Malformed> {
    let mut r = Reader::new(payload);
    let m = match r.u8()? {
        t @ (2 | 3) => {
            // Flags the room doesn't know are dropped, as TypeScript rooms drop them.
            let flags = r.u8()?;
            skip_view(&mut r, flags)?;
            if flags & FLAG_ENTITY != 0 && flags & FLAG_TO != 0 {
                return Err(Malformed(
                    "a message goes to players or to an entity's owner, not both",
                ));
            }
            let entity = if flags & FLAG_ENTITY != 0 {
                Some(r.varint()?)
            } else {
                None
            };
            let to = if flags & FLAG_TO != 0 {
                let n = r.varint()?;
                if n == 0 || n > MAX_RECIPIENTS {
                    return Err(Malformed("a message lists 1 to 16 players"));
                }
                let mut players = Vec::with_capacity(n as usize);
                for _ in 0..n {
                    players.push(r.string("player")?);
                }
                Some(players)
            } else {
                None
            };
            ClientMessage::Message {
                unreliable: t == 3,
                json: flags & FLAG_JSON != 0,
                to,
                entity,
                payload: r.rest(),
            }
        }
        5 => {
            let client_time = f64(&mut r)?;
            if r.remaining() > 0 {
                f64(&mut r)?;
            }
            ClientMessage::Ping { client_time }
        }
        6 => {
            let n = r.varint()?;
            if n > MAX_WRITES {
                return Err(Malformed("too many writes"));
            }
            let mut writes = Vec::with_capacity(n as usize);
            for _ in 0..n {
                writes.push(EntityWrite {
                    id: r.varint()?,
                    changes: r.bytes()?,
                });
            }
            let seq = if r.remaining() > 0 {
                Some(r.varint()?)
            } else {
                None
            };
            let update = if r.remaining() > 0 {
                Some(r.varint()?)
            } else {
                None
            };
            ClientMessage::Write {
                writes,
                seq,
                update,
            }
        }
        7 => {
            let id = r.varint()?;
            let name = r.string("call name")?;
            let flags = r.u8()?;
            skip_view(&mut r, flags)?;
            ClientMessage::Call {
                id,
                name,
                json: flags & FLAG_JSON != 0,
                payload: r.rest(),
            }
        }
        9 => {
            let update = r.varint()?;
            let n = r.varint()?;
            if n > MAX_RESUME_IDS {
                return Err(Malformed("too many entity IDs to resume"));
            }
            let mut ids = Vec::with_capacity(n as usize);
            let mut last: u64 = 0;
            for i in 0..n {
                let gap = r.varint()?;
                if i > 0 && gap == 0 {
                    return Err(Malformed("resume IDs must rise"));
                }
                last = last
                    .checked_add(gap)
                    .ok_or(Malformed("resume ID out of range"))?;
                ids.push(last);
            }
            ClientMessage::Resume { update, ids }
        }
        _ => return Err(Malformed("a native room doesn't take this message")),
    };
    r.end()?;
    Ok(m)
}

/// Reads past a `FLAG_VIEW` view tick, a `varint` and a `u8` fraction.
fn skip_view(r: &mut Reader, flags: u8) -> Result<(), Malformed> {
    if flags & FLAG_VIEW != 0 {
        r.varint()?;
        r.u8()?;
    }
    Ok(())
}

pub(crate) fn f64(r: &mut Reader) -> Result<f64, Malformed> {
    let lo = u64::from(r.u32()?);
    let hi = u64::from(r.u32()?);
    Ok(f64::from_bits(lo | hi << 32))
}

pub(crate) fn put_f64(w: &mut Writer<'_>, v: f64) {
    w.raw(&v.to_le_bytes());
}

/// Decodes a presence status write: `encodeChanges` output that may only set `status`. Returns
/// the status JSON as the client sent it, or None for no change.
pub fn decode_status(changes: Bytes) -> Result<Option<String>, Malformed> {
    let mut r = Reader::new(changes);
    let n = r.varint()?;
    let mut status = None;
    for _ in 0..n {
        if r.varint()? != STATUS_FIELD * 2 {
            return Err(Malformed("a player may write only its presence status"));
        }
        let text = r.string("status")?;
        if serde_json::from_str::<&RawValue>(&text).is_err() {
            return Err(Malformed("the presence status isn't JSON"));
        }
        status = Some(text);
    }
    r.end()?;
    Ok(status)
}

/// Decodes field changes that must be empty, as a write to the empty private state is.
pub fn decode_no_changes(changes: Bytes) -> Result<(), Malformed> {
    let mut r = Reader::new(changes);
    if r.varint()? != 0 {
        return Err(Malformed("the private state has no fields"));
    }
    r.end()?;
    Ok(())
}

pub fn message(unreliable: bool, json: bool, from: &str, payload: &[u8]) -> Bytes {
    encode_with(|w| {
        w.u8(if unreliable { 3 } else { 2 })
            .u8(if json {
                FLAG_JSON | FLAG_FROM
            } else {
                FLAG_FROM
            })
            .string(from)
            .raw(payload);
    })
}

/// An entity message as the room sends it on to the entity's owner: the sender and the entity.
pub fn entity_message(
    unreliable: bool,
    json: bool,
    from: &str,
    entity: u64,
    payload: &[u8],
) -> Bytes {
    let flags = FLAG_FROM | FLAG_ENTITY | if json { FLAG_JSON } else { 0 };
    encode_with(|w| {
        w.u8(if unreliable { 3 } else { 2 })
            .u8(flags)
            .string(from)
            .varint(entity)
            .raw(payload);
    })
}

pub fn state(part: &[u8]) -> Bytes {
    encode_with(|w| {
        w.u8(4).raw(part);
    })
}

/// The last write message of a connection's the room applied, from protocol 9.
pub fn wrote(seq: u64) -> Bytes {
    encode_with(|w| {
        w.u8(17).varint(seq);
    })
}

pub fn pong(client_time: f64, tick: u64, server_time: f64) -> Bytes {
    encode_with(|w| {
        w.u8(5);
        put_f64(w, client_time);
        w.varint(tick);
        put_f64(w, server_time);
    })
}

pub fn peers(speakers: &[String], listeners: &[String]) -> Bytes {
    encode_with(|w| {
        w.u8(9).varint(speakers.len() as u64);
        for p in speakers {
            w.string(p);
        }
        w.varint(listeners.len() as u64);
        for p in listeners {
            w.string(p);
        }
    })
}

pub fn reply(id: u64, json: bool, payload: &[u8]) -> Bytes {
    encode_with(|w| {
        w.u8(10)
            .varint(id)
            .u8(if json { FLAG_JSON } else { 0 })
            .raw(payload);
    })
}

pub fn error(id: u64, message: &str) -> Bytes {
    encode_with(|w| {
        w.u8(11).varint(id).string(message);
    })
}

/// The leader's player ID, empty for none.
pub fn leader(player: &str) -> Bytes {
    encode_with(|w| {
        w.u8(13).string(player);
    })
}

/// The `lobby` message: the lobby's state as JSON.
pub fn lobby(json: &str) -> Bytes {
    encode_with(|w| {
        w.u8(14).string(json);
    })
}

/// An entity of a kind without fields entering a view, as the shared and private state do.
pub fn enter_empty(kind: u64, id: u64, owner: &str) -> Bytes {
    encode_with(|w| {
        w.u8(OP_ENTER).varint(kind).varint(id).string(owner);
    })
}

/// A presence of kind index `kind` entering a view; its owner is its player.
pub fn enter_presence(
    kind: u64,
    id: u64,
    player: &str,
    name: &str,
    status: &str,
    connected: bool,
) -> Bytes {
    encode_with(|w| {
        w.u8(OP_ENTER)
            .varint(kind)
            .varint(id)
            .string(player)
            .string(player)
            .string(name)
            .string(status)
            .u8(u8::from(connected));
    })
}

/// A field of a presence that changed, with its new value.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum PresenceChange<'a> {
    Name(&'a str),
    Status(&'a str),
    Connected(bool),
}

pub fn change_presence(id: u64, changes: &[PresenceChange<'_>]) -> Bytes {
    let body = encode_with(|w| {
        w.varint(changes.len() as u64);
        for c in changes {
            match *c {
                PresenceChange::Name(v) => w.varint(NAME_FIELD * 2).string(v),
                PresenceChange::Status(v) => w.varint(STATUS_FIELD * 2).string(v),
                PresenceChange::Connected(v) => w.varint(CONNECTED_FIELD * 2).u8(u8::from(v)),
            };
        }
    });
    encode_with(|w| {
        w.u8(OP_CHANGE).varint(id).bytes(&body);
    })
}

/// An entity entering a view with every field; `owner` is "" for the room.
pub fn enter(kind_index: u64, kind: &Kind, id: u64, owner: &str, values: &[Value]) -> Bytes {
    encode_with(|w| {
        w.u8(OP_ENTER).varint(kind_index).varint(id).string(owner);
        for (f, v) in kind.fields.iter().zip(values) {
            v.write(f.ty, w);
        }
    })
}

/// Field changes as `encodeChanges` writes them.
pub fn changes(kind: &Kind, values: &[Value], fields: &[usize]) -> Bytes {
    encode_with(|w| {
        w.varint(fields.len() as u64);
        for &i in fields {
            w.varint(i as u64 * 2);
            values[i].write(kind.fields[i].ty, w);
        }
    })
}

/// A change or, with OP_CORRECT, a correction of an entity's `fields`.
pub fn change(op: u8, id: u64, kind: &Kind, values: &[Value], fields: &[usize]) -> Bytes {
    let body = changes(kind, values, fields);
    encode_with(|w| {
        w.u8(op).varint(id).bytes(&body);
    })
}

pub fn owner(id: u64, owner: &str) -> Bytes {
    encode_with(|w| {
        w.u8(OP_OWNER).varint(id).string(owner);
    })
}

/// An owner write's field changes, decoded with the entity's kind.
#[derive(Debug)]
pub struct Changes {
    pub values: Vec<(usize, Value)>,
    /// False when the write sets a field that isn't writable, patches one, or goes over a
    /// type's limit: the room refuses it whole.
    pub ok: bool,
}

/// Decodes field changes as `decodeChanges` does. A field the kind doesn't have, or a value that
/// doesn't decode, is malformed.
pub fn decode_changes(kind: &Kind, body: Bytes) -> Result<Changes, Malformed> {
    let mut r = Reader::new(body);
    let n = r.varint()?;
    let mut values = Vec::new();
    let mut ok = true;
    for _ in 0..n {
        let tag = r.varint()?;
        let field = usize::try_from(tag / 2).map_err(|_| Malformed("unknown field"))?;
        let f = kind.fields.get(field).ok_or(Malformed("unknown field"))?;
        if tag % 2 == 1 {
            for _ in 0..r.varint()? {
                r.varint()?;
                r.bytes()?;
            }
            ok = false;
            continue;
        }
        let v = f.ty.read(&mut r)?;
        let accepted = f.accept(&v);
        if !f.writable || accepted.is_none() {
            ok = false;
        }
        values.push((field, accepted.unwrap_or(v)));
    }
    r.end()?;
    Ok(Changes { values, ok })
}

pub fn leave(id: u64) -> Bytes {
    encode_with(|w| {
        w.u8(OP_LEAVE).varint(id);
    })
}

/// Packs ops into state update parts of about MAX_PART bytes, as `packParts` does. The first
/// part carries `first_flags`, and the last PART_END.
pub fn pack_parts(
    update: u64,
    tick: u64,
    generation: u64,
    first_flags: u8,
    ops: &[Bytes],
) -> Vec<Vec<u8>> {
    let header = |flags: u8| {
        encode_with(|w| {
            w.u8(flags).varint(update).varint(tick).varint(generation);
        })
        .to_vec()
    };
    let mut parts = Vec::new();
    let mut part = header(first_flags);
    let mut empty = true;
    for op in ops {
        if !empty && part.len() + op.len() > MAX_PART {
            parts.push(std::mem::replace(&mut part, header(0)));
        }
        part.extend_from_slice(op);
        empty = false;
    }
    part[0] |= PART_END;
    parts.push(part);
    parts
}

/// A part with its ops compressed, when they're at least 1 KB and come out at most seven
/// eighths of that; otherwise the part as it is.
pub fn deflated(part: Vec<u8>) -> Vec<u8> {
    let at = ops_offset(&part);
    let n = part.len() - at;
    if !(DEFLATE_FROM..=MAX_PART).contains(&n) {
        return part;
    }
    let mut encoder = DeflateEncoder::new(Vec::with_capacity(n), Compression::fast());
    let ops = match encoder
        .write_all(&part[at..])
        .and_then(|()| encoder.finish())
    {
        Ok(ops) => ops,
        Err(_) => return part,
    };
    if ops.len() * 8 > n * 7 {
        return part;
    }
    let mut out = Vec::with_capacity(at + ops.len());
    out.extend_from_slice(&part[..at]);
    out[0] |= PART_DEFLATE;
    out.extend_from_slice(&ops);
    out
}

fn ops_offset(part: &[u8]) -> usize {
    let mut at = 1;
    for _ in 0..3 {
        while part.get(at).is_some_and(|b| b & 0x80 != 0) {
            at += 1;
        }
        at += 1;
    }
    at.min(part.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_schema_hash_matches_the_typescript_one() {
        assert_eq!(EMPTY_SCHEMA_HASH, 0x92b2_3f35_e145_3d14);
        assert_eq!(legacy_fnv1a(EMPTY_SCHEMA.as_bytes()), 0x9437_de34);
    }

    #[test]
    fn message_to_listed_players_decodes() {
        let payload = Bytes::from_static(b"\x02\x03\x02\x01a\x01b{}");
        let m = decode_client(payload).expect("valid message");
        assert_eq!(
            m,
            ClientMessage::Message {
                unreliable: false,
                json: true,
                to: Some(vec!["a".into(), "b".into()]),
                entity: None,
                payload: Bytes::from_static(b"{}"),
            }
        );
    }

    #[test]
    fn a_view_tick_on_a_message_or_call_is_skipped() {
        let payload = Bytes::from_static(b"\x02\x07\x96\x01\x80\x01\x01a{}");
        let m = decode_client(payload).expect("valid message");
        assert_eq!(
            m,
            ClientMessage::Message {
                unreliable: false,
                json: true,
                to: Some(vec!["a".into()]),
                entity: None,
                payload: Bytes::from_static(b"{}"),
            }
        );
        let call = Bytes::from_static(b"\x07\x01\x02go\x05\x0a\x40[]");
        let m = decode_client(call).expect("valid call");
        assert_eq!(
            m,
            ClientMessage::Call {
                id: 1,
                name: "go".into(),
                json: true,
                payload: Bytes::from_static(b"[]"),
            }
        );
    }

    #[test]
    fn an_entity_message_names_its_entity_after_the_view_tick_and_never_lists_players() {
        let payload = Bytes::from_static(b"\x02\x0d\x96\x01\x80\x2a{}");
        assert_eq!(
            decode_client(payload),
            Ok(ClientMessage::Message {
                unreliable: false,
                json: true,
                to: None,
                entity: Some(42),
                payload: Bytes::from_static(b"{}"),
            })
        );
        assert!(decode_client(Bytes::from_static(b"\x02\x0a\x2a\x01\x01a")).is_err());
        let sent = entity_message(true, false, "bob", 300, b"\x01");
        assert_eq!(&sent[..], b"\x03\x0a\x03bob\xac\x02\x01");
    }

    #[test]
    fn a_write_ends_with_its_sequence_and_update_numbers() {
        let w = |tail: &'static [u8]| {
            let mut b = vec![6u8, 1, 2, 1, 0];
            b.extend_from_slice(tail);
            decode_client(Bytes::from(b)).expect("valid write")
        };
        let ClientMessage::Write { seq, update, .. } = w(b"\x07\x2a") else {
            panic!("a write")
        };
        assert_eq!((seq, update), (Some(7), Some(42)));
        let ClientMessage::Write { seq, update, .. } = w(b"\x07") else {
            panic!("a write")
        };
        assert_eq!((seq, update), (Some(7), None));
    }

    #[test]
    fn message_listing_seventeen_players_is_refused() {
        let mut b = vec![2u8, FLAG_TO, 17];
        for _ in 0..17 {
            b.extend_from_slice(b"\x01a");
        }
        assert!(decode_client(Bytes::from(b)).is_err());
    }

    #[test]
    fn inputs_and_hellos_are_refused() {
        assert!(decode_client(Bytes::from_static(b"\x04\x00")).is_err());
        assert!(decode_client(Bytes::from_static(b"\x01")).is_err());
    }

    #[test]
    fn ping_with_rtt_decodes_and_trailing_bytes_are_refused() {
        let mut b = vec![5u8];
        b.extend_from_slice(&1.5f64.to_le_bytes());
        b.extend_from_slice(&20.0f64.to_le_bytes());
        assert_eq!(
            decode_client(Bytes::from(b.clone())),
            Ok(ClientMessage::Ping { client_time: 1.5 })
        );
        b.push(0);
        assert!(decode_client(Bytes::from(b)).is_err());
    }

    #[test]
    fn status_write_must_be_json_of_the_status_field() {
        let ok = encode_with(|w| {
            w.varint(1).varint(4).string("{\"a\":1}");
        });
        assert_eq!(decode_status(ok), Ok(Some("{\"a\":1}".to_owned())));
        let name = encode_with(|w| {
            w.varint(1).varint(2).string("x");
        });
        assert!(decode_status(name).is_err());
        let invalid = encode_with(|w| {
            w.varint(1).varint(4).string("{");
        });
        assert!(decode_status(invalid).is_err());
    }

    #[test]
    fn large_parts_are_compressed_and_small_ones_are_not() {
        let small = pack_parts(1, 1, 1, 0, &[leave(5)]).remove(0);
        assert_eq!(deflated(small.clone()), small);
        let ops: Vec<Bytes> = (0..200)
            .map(|i| enter_presence(PRESENCE_KIND, i, "player", "name", "null", true))
            .collect();
        let big = pack_parts(1, 1, 1, PART_RESET, &ops).remove(0);
        let out = deflated(big.clone());
        assert_eq!(out[0], big[0] | PART_DEFLATE);
        assert!(out.len() < big.len());
    }
}
