use bytes::Bytes;

use crate::codec::{DecodeError, Frame, Reader, Writer};
use crate::ids::*;
use crate::wire::*;
use crate::{DEFAULT_ROOM_TYPE, MAX_FRAME, MAX_STATE_FRAME};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WakeReason {
    Connect,
    Api,
    /// The control server woke the room for its alarm.
    Alarm,
    /// A connection held while the room slept sent something.
    Message,
}

impl WakeReason {
    pub fn to_u8(self) -> u8 {
        match self {
            WakeReason::Connect => 0,
            WakeReason::Api => 1,
            WakeReason::Alarm => 2,
            WakeReason::Message => 3,
        }
    }

    pub fn from_u8(v: u8) -> Option<WakeReason> {
        match v {
            0 => Some(WakeReason::Connect),
            1 => Some(WakeReason::Api),
            2 => Some(WakeReason::Alarm),
            3 => Some(WakeReason::Message),
            _ => None,
        }
    }
}

/// Why a room hibernated. Clients reconnect after an idle hibernation, which only happens to a
/// room with no connections, and don't after one the room asked for. A sleeping room's router
/// holds its connections.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HibernateReason {
    Idle,
    Requested,
    /// `drain` when the room sleeps because its host daemon drains, so connections the router
    /// can't hold reconnect rather than close as for a hibernation the room asked for.
    Sleeping {
        drain: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Open {
    pub room: RoomKey,
    pub generation: Generation,
    pub connection: ConnectionId,
    pub player: PlayerId,
    pub meta: String,
    /// The schema hash the client sent in `hello`, which the room host checks against its build's:
    /// 64 bits from client protocol 7, a 32-bit hash zero-extended before.
    pub schema_hash: u64,
    /// The client protocol the connection speaks and the resume generation from its `hello`, or
    /// 0. Routers always set it; on the wire only when set.
    pub client: Option<ClientHello>,
    /// The connection was held while the room slept, and the room restores it rather than
    /// running a join. On the wire after `client`, only when set.
    pub slept: bool,
    /// For a connection held while the room slept, how many milliseconds before this `open` its
    /// client connected, so the host daemon keeps the newest of a player's connections through
    /// two routers. On the wire after `slept`, only when set, from link 12.
    pub connected_ms: Option<u64>,
    /// Goes as the `open` of link and room host socket version 10, which carries the low 32 bits
    /// of `schema_hash`, for a peer of that version. Set when one was read.
    pub v10: bool,
}

/// What the room host needs to know of a client's `hello`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClientHello {
    pub protocol: u64,
    pub resume: Generation,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Data {
    pub room: RoomKey,
    pub generation: Generation,
    pub connection: ConnectionId,
    pub flags: u8,
    pub payload: Bytes,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Close {
    pub room: RoomKey,
    pub generation: Generation,
    pub connection: ConnectionId,
    pub code: u16,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Api {
    pub room: RoomKey,
    pub generation: Generation,
    pub request: RequestId,
    pub call: String,
}

/// The `send` frame: a payload for one connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unicast {
    pub room: RoomKey,
    pub generation: Generation,
    pub connection: ConnectionId,
    pub flags: u8,
    pub payload: Bytes,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Broadcast {
    pub room: RoomKey,
    pub generation: Generation,
    pub except: Option<ConnectionId>,
    pub flags: u8,
    pub payload: Bytes,
}

/// The room host closing a connection. The router closes it with `code` if it's 4004, and
/// with 4006 otherwise.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Kick {
    pub room: RoomKey,
    pub generation: Generation,
    pub connection: ConnectionId,
    pub code: u16,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiReply {
    pub room: RoomKey,
    pub generation: Generation,
    pub request: RequestId,
    pub ok: bool,
    pub result: String,
}

/// Parent (host daemon or agent) to room host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParentFrame {
    Open(Open),
    Data(Data),
    Close(Close),
    Api(Api),
    /// The trailing fields go on the wire only when one of them, or one after it, is set.
    StartRoom {
        room: RoomKey,
        generation: Generation,
        base: Bytes,
        log: Vec<Bytes>,
        join_code: Option<String>,
        /// The project's `voice.maxSpeakers`, a ceiling on the room's own.
        max_speakers: Option<u32>,
        /// The room's `meta` as JSON, from its record.
        meta: Option<String>,
        /// The player who created the room, from its record.
        creator: Option<String>,
        /// The room's type, `None` for the type named `default`.
        room_type: Option<String>,
        /// The room's capacity: its record's `maxPlayers`, or its size's connection limit.
        max_players: Option<u32>,
        size: Option<RoomSize>,
        /// The handoff that created the room, as JSON, from its record. On the wire only after
        /// `size`.
        handoff: Option<String>,
        /// Why the room woke. On the wire only after `size` and `handoff`.
        reason: Option<WakeReason>,
    },
    /// With `sleep`, the room saves its presence and connections and runs no leave hooks; on
    /// the wire only when set.
    HibernateRoom {
        room: RoomKey,
        generation: Generation,
        sleep: bool,
    },
    StopRoom {
        room: RoomKey,
        generation: Generation,
        save: bool,
    },
    RequestBase {
        room: RoomKey,
        generation: Generation,
    },
    /// The answer to a `room-host-hello`: the version the socket speaks.
    Hello {
        version: u64,
    },
    /// The data service's reply to a `query`, as JSON.
    QueryReply {
        room: RoomKey,
        generation: Generation,
        id: u64,
        reply: String,
    },
    /// The router's answer to a `handoff` of the same ID, as JSON.
    HandoffReply {
        room: RoomKey,
        generation: Generation,
        id: u64,
        reply: String,
    },
    /// The router's `woken`, which a room waking from sleep waits for.
    Woken {
        room: RoomKey,
        generation: Generation,
    },
}

/// Room host to parent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RoomHostFrame {
    Send(Unicast),
    Broadcast(Broadcast),
    Kick(Kick),
    ApiReply(ApiReply),
    Hello {
        version: u64,
        build: BuildId,
        /// The client protocol the room host speaks, which a parent requires.
        client_protocol: Option<u64>,
    },
    RoomStarted {
        room: RoomKey,
        generation: Generation,
        tick_rate: u16,
        /// The room state version the room migrated from on start, or 0 when it didn't migrate.
        migrated_from: u64,
        /// The players muted on voice when the room started; on the wire only when there are any
        /// or `can_sleep` follows.
        voice_mutes: Vec<PlayerId>,
        /// The room's definition has `sleep`, so a drain can put it to sleep; on the wire only
        /// when set.
        can_sleep: bool,
    },
    RoomHibernated {
        room: RoomKey,
        generation: Generation,
        base: Bytes,
    },
    StoreAppend {
        room: RoomKey,
        generation: Generation,
        batch: Bytes,
    },
    StoreBase {
        room: RoomKey,
        generation: Generation,
        base: Bytes,
    },
    RoomStopped {
        room: RoomKey,
        generation: Generation,
        reason: String,
    },
    /// `Idle` asks for the hibernation a room with no connections gets; on the wire only when
    /// `Idle`.
    HibernateRequest {
        room: RoomKey,
        generation: Generation,
        reason: HibernateReason,
    },
    /// The room's alarm in wall-clock milliseconds, or `None` when it has none, after each change
    /// and when the room starts with one. Only the room host's word: it decides
    /// when its own room may hibernate.
    Alarm {
        room: RoomKey,
        generation: Generation,
        at: Option<u64>,
    },
    /// The room asks to sleep: to hibernate while the router holds its connections.
    SleepRequest {
        room: RoomKey,
        generation: Generation,
    },
    Stats(String),
    /// Starts a recording under `id`. The header is the room host's; the host daemon stores it
    /// unread.
    ReplayStart {
        room: RoomKey,
        generation: Generation,
        id: String,
        header: Bytes,
    },
    /// One tick of the recording. Bit 0 of `flags` says `records` begin with a full state.
    ReplayChunk {
        room: RoomKey,
        generation: Generation,
        flags: u8,
        tick: u64,
        records: Bytes,
    },
    ReplayEnd {
        room: RoomKey,
        generation: Generation,
    },
    /// Keeps the last `seconds` of the recording as a clip under `id`. `share` lets players
    /// download it; on the wire only when set.
    Clip {
        room: RoomKey,
        generation: Generation,
        id: String,
        seconds: u16,
        share: bool,
    },
    /// The players the room muted on voice, all of them, after the set changed.
    VoiceMutes {
        room: RoomKey,
        generation: Generation,
        players: Vec<PlayerId>,
    },
    /// A data service operation as JSON, without `project` or `caller`, which the parent
    /// answers with one `query-reply` of the same ID.
    Query {
        room: RoomKey,
        generation: Generation,
        id: u64,
        operation: String,
    },
    /// Asks the router to move people connected to the room into another room, as JSON, which
    /// the parent answers with one `handoff-reply` of the same ID.
    Handoff {
        room: RoomKey,
        generation: Generation,
        id: u64,
        handoff: String,
    },
    /// The room lists itself for quick join and the public list, or takes itself off them.
    Public {
        room: RoomKey,
        generation: Generation,
        public: bool,
    },
}

/// What a frame costs in a queue: its payload plus a little for the rest.
pub const FRAME_OVERHEAD: usize = 256;

impl ParentFrame {
    /// What the frame costs in a room host's queue. A `start-room`'s room state isn't counted:
    /// it's bounded by the room's own state limit, one `start-room` per room the room host
    /// runs, and the host daemon holds that state for the room anyway.
    pub fn weight(&self) -> usize {
        FRAME_OVERHEAD
            + match self {
                ParentFrame::Open(o) => o.meta.len(),
                ParentFrame::Data(d) => d.payload.len(),
                ParentFrame::Api(a) => a.call.len(),
                ParentFrame::StartRoom { meta, handoff, .. } => {
                    meta.as_ref().map_or(0, String::len) + handoff.as_ref().map_or(0, String::len)
                }
                ParentFrame::QueryReply { reply, .. } | ParentFrame::HandoffReply { reply, .. } => {
                    reply.len()
                }
                _ => 0,
            }
    }
}

/// A `varint` at the end of a frame that senders leave out when unset.
fn optional_u32(r: &mut Reader, field: &'static str) -> Result<Option<u32>, DecodeError> {
    if r.remaining() == 0 {
        return Ok(None);
    }
    u32::try_from(r.varint()?)
        .map(Some)
        .map_err(|_| DecodeError::Value(field))
}

impl Open {
    pub fn put(&self, w: &mut Writer<'_>) {
        put_room(w, &self.room, self.generation);
        w.varint(self.connection.0)
            .string(self.player.as_str())
            .string(&self.meta);
        if self.v10 {
            // A version 10 peer compares the low 32 bits, all a 32-bit hash has.
            w.u32(self.schema_hash as u32);
        } else {
            w.u64(self.schema_hash);
        }
        if let Some(c) = self.client {
            w.varint(c.protocol).varint(c.resume.0);
            if self.slept {
                w.u8(1);
                if let Some(ms) = self.connected_ms {
                    w.varint(ms);
                }
            }
        }
    }

    pub fn read(r: &mut Reader, v10: bool) -> Result<Self, DecodeError> {
        let (room, generation) = room(r)?;
        Ok(Open {
            room,
            generation,
            connection: connection(r)?,
            player: PlayerId::try_from(r.string("player")?)?,
            meta: r.string("meta")?,
            schema_hash: if v10 { u64::from(r.u32()?) } else { r.u64()? },
            client: if r.remaining() > 0 {
                Some(ClientHello {
                    protocol: r.varint()?,
                    resume: Generation(r.varint()?),
                })
            } else {
                None
            },
            slept: r.remaining() > 0 && bool_u8(r, "slept")?,
            connected_ms: if r.remaining() > 0 {
                Some(r.varint()?)
            } else {
                None
            },
            v10,
        })
    }
}

impl Data {
    pub fn put(&self, w: &mut Writer<'_>) {
        put_room(w, &self.room, self.generation);
        w.varint(self.connection.0)
            .u8(self.flags)
            .raw(&self.payload);
    }

    pub fn read(r: &mut Reader) -> Result<Self, DecodeError> {
        let (room, generation) = room(r)?;
        Ok(Data {
            room,
            generation,
            connection: connection(r)?,
            flags: r.u8()?,
            payload: r.rest(),
        })
    }
}

impl Close {
    pub fn put(&self, w: &mut Writer<'_>) {
        put_room(w, &self.room, self.generation);
        w.varint(self.connection.0).u16(self.code);
    }

    pub fn read(r: &mut Reader) -> Result<Self, DecodeError> {
        let (room, generation) = room(r)?;
        Ok(Close {
            room,
            generation,
            connection: connection(r)?,
            code: r.u16()?,
        })
    }
}

impl Api {
    pub fn put(&self, w: &mut Writer<'_>) {
        put_room(w, &self.room, self.generation);
        w.varint(self.request.0).string(&self.call);
    }

    pub fn read(r: &mut Reader) -> Result<Self, DecodeError> {
        let (room, generation) = room(r)?;
        Ok(Api {
            room,
            generation,
            request: RequestId(r.varint()?),
            call: r.string("call")?,
        })
    }
}

impl Unicast {
    pub fn put(&self, w: &mut Writer<'_>) {
        put_room(w, &self.room, self.generation);
        w.varint(self.connection.0)
            .u8(self.flags)
            .raw(&self.payload);
    }

    pub fn read(r: &mut Reader) -> Result<Self, DecodeError> {
        let (room, generation) = room(r)?;
        Ok(Unicast {
            room,
            generation,
            connection: connection(r)?,
            flags: r.u8()?,
            payload: r.rest(),
        })
    }
}

impl Broadcast {
    pub fn put(&self, w: &mut Writer<'_>) {
        put_room(w, &self.room, self.generation);
        w.varint(self.except.map_or(0, |c| c.0))
            .u8(self.flags)
            .raw(&self.payload);
    }

    pub fn read(r: &mut Reader) -> Result<Self, DecodeError> {
        let (room, generation) = room(r)?;
        let except = match r.varint()? {
            0 => None,
            c => Some(ConnectionId(c)),
        };
        Ok(Broadcast {
            room,
            generation,
            except,
            flags: r.u8()?,
            payload: r.rest(),
        })
    }
}

impl Kick {
    pub fn put(&self, w: &mut Writer<'_>) {
        put_room(w, &self.room, self.generation);
        w.varint(self.connection.0)
            .u16(self.code)
            .string(&self.reason);
    }

    pub fn read(r: &mut Reader) -> Result<Self, DecodeError> {
        let (room, generation) = room(r)?;
        Ok(Kick {
            room,
            generation,
            connection: connection(r)?,
            code: r.u16()?,
            reason: r.string("reason")?,
        })
    }
}

impl ApiReply {
    pub fn put(&self, w: &mut Writer<'_>) {
        put_room(w, &self.room, self.generation);
        w.varint(self.request.0)
            .u8(u8::from(self.ok))
            .string(&self.result);
    }

    pub fn read(r: &mut Reader) -> Result<Self, DecodeError> {
        let (room, generation) = room(r)?;
        Ok(ApiReply {
            room,
            generation,
            request: RequestId(r.varint()?),
            ok: bool_u8(r, "ok")?,
            result: r.string("result")?,
        })
    }
}

impl Frame for ParentFrame {
    fn frame_type(&self) -> u8 {
        match self {
            ParentFrame::Open(o) if o.v10 => 0x02,
            ParentFrame::Open(_) => 0x28,
            ParentFrame::Data(_) => 0x03,
            ParentFrame::Close(_) => 0x04,
            ParentFrame::Api(_) => 0x05,
            ParentFrame::StartRoom { .. } => 0x20,
            ParentFrame::HibernateRoom { .. } => 0x21,
            ParentFrame::StopRoom { .. } => 0x22,
            ParentFrame::RequestBase { .. } => 0x23,
            ParentFrame::Hello { .. } => 0x24,
            ParentFrame::QueryReply { .. } => 0x25,
            ParentFrame::HandoffReply { .. } => 0x26,
            ParentFrame::Woken { .. } => 0x27,
        }
    }

    fn encode_body(&self, w: &mut Writer<'_>) {
        match self {
            ParentFrame::Open(f) => f.put(w),
            ParentFrame::Data(f) => f.put(w),
            ParentFrame::Close(f) => f.put(w),
            ParentFrame::Api(f) => f.put(w),
            ParentFrame::StartRoom {
                room,
                generation,
                base,
                log,
                join_code,
                max_speakers,
                meta,
                creator,
                room_type,
                size,
                max_players,
                handoff,
                reason,
            } => {
                put_room(w, room, *generation);
                w.bytes(base).varint(log.len() as u64);
                for batch in log {
                    w.bytes(batch);
                }
                let typed = room_type.is_some() || max_players.is_some() || size.is_some();
                let described = meta.is_some() || creator.is_some() || typed;
                if join_code.is_some() || max_speakers.is_some() || described {
                    w.string(join_code.as_deref().unwrap_or(""))
                        .varint(u64::from(max_speakers.unwrap_or(0)));
                }
                if described {
                    w.string(meta.as_deref().unwrap_or(""))
                        .string(creator.as_deref().unwrap_or(""));
                }
                if typed {
                    w.string(room_type.as_deref().unwrap_or(""));
                }
                if max_players.is_some() || size.is_some() {
                    w.varint(u64::from(max_players.unwrap_or(0)));
                }
                if let Some(size) = size {
                    w.u8(size.to_u8());
                    if handoff.is_some() || reason.is_some() {
                        w.string(handoff.as_deref().unwrap_or(""));
                    }
                    if let Some(reason) = reason {
                        w.u8(reason.to_u8());
                    }
                }
            }
            ParentFrame::Hello { version } => {
                w.varint(*version);
            }
            ParentFrame::QueryReply {
                room,
                generation,
                id,
                reply,
            }
            | ParentFrame::HandoffReply {
                room,
                generation,
                id,
                reply,
            } => {
                put_room(w, room, *generation);
                w.varint(*id).string(reply);
            }
            ParentFrame::HibernateRoom {
                room,
                generation,
                sleep,
            } => {
                put_room(w, room, *generation);
                if *sleep {
                    w.u8(1);
                }
            }
            ParentFrame::RequestBase { room, generation }
            | ParentFrame::Woken { room, generation } => put_room(w, room, *generation),
            ParentFrame::StopRoom {
                room,
                generation,
                save,
            } => {
                put_room(w, room, *generation);
                w.u8(u8::from(*save));
            }
        }
    }

    fn decode(frame_type: u8, r: &mut Reader) -> Result<Self, DecodeError> {
        Ok(match frame_type {
            0x02 => ParentFrame::Open(Open::read(r, true)?),
            0x28 => ParentFrame::Open(Open::read(r, false)?),
            0x03 => ParentFrame::Data(Data::read(r)?),
            0x04 => ParentFrame::Close(Close::read(r)?),
            0x05 => ParentFrame::Api(Api::read(r)?),
            0x20 => {
                let (room, generation) = room(r)?;
                let base = r.bytes()?;
                let count = r.varint()?;
                let mut log = Vec::with_capacity(capacity(count, r));
                for _ in 0..count {
                    log.push(r.bytes()?);
                }
                let (join_code, max_speakers) = if r.remaining() > 0 {
                    let code = r.string("join code")?;
                    let max = Some(
                        u32::try_from(r.varint()?)
                            .map_err(|_| DecodeError::Value("max speakers"))?,
                    )
                    .filter(|&n| n > 0);
                    ((!code.is_empty()).then_some(code), max)
                } else {
                    (None, None)
                };
                let (meta, creator) = if r.remaining() > 0 {
                    let meta = r.string("meta")?;
                    let creator = r.string("creator")?;
                    (
                        (!meta.is_empty()).then_some(meta),
                        (!creator.is_empty()).then_some(creator),
                    )
                } else {
                    (None, None)
                };
                let room_type = if r.remaining() > 0 {
                    Some(r.string("room type")?).filter(|t| !t.is_empty() && t != DEFAULT_ROOM_TYPE)
                } else {
                    None
                };
                let max_players = optional_u32(r, "max players")?.filter(|&n| n > 0);
                let size = if r.remaining() > 0 {
                    Some(RoomSize::from_u8(r.u8()?).ok_or(DecodeError::Value("room size"))?)
                } else {
                    None
                };
                let handoff = if r.remaining() > 0 {
                    Some(r.string("handoff")?).filter(|h| !h.is_empty())
                } else {
                    None
                };
                let reason = if r.remaining() > 0 {
                    Some(WakeReason::from_u8(r.u8()?).ok_or(DecodeError::Value("wake reason"))?)
                } else {
                    None
                };
                ParentFrame::StartRoom {
                    room,
                    generation,
                    base,
                    log,
                    join_code,
                    max_speakers,
                    meta,
                    creator,
                    room_type,
                    size,
                    max_players,
                    handoff,
                    reason,
                }
            }
            0x21 => {
                let (room, generation) = room(r)?;
                ParentFrame::HibernateRoom {
                    room,
                    generation,
                    sleep: r.remaining() > 0 && bool_u8(r, "sleep")?,
                }
            }
            0x22 => {
                let (room, generation) = room(r)?;
                ParentFrame::StopRoom {
                    room,
                    generation,
                    save: bool_u8(r, "save")?,
                }
            }
            0x23 => {
                let (room, generation) = room(r)?;
                ParentFrame::RequestBase { room, generation }
            }
            0x24 => ParentFrame::Hello {
                version: r.varint()?,
            },
            0x25 => {
                let (room, generation) = room(r)?;
                ParentFrame::QueryReply {
                    room,
                    generation,
                    id: r.varint()?,
                    reply: r.string("query reply")?,
                }
            }
            0x26 => {
                let (room, generation) = room(r)?;
                ParentFrame::HandoffReply {
                    room,
                    generation,
                    id: r.varint()?,
                    reply: r.string("handoff reply")?,
                }
            }
            0x27 => {
                let (room, generation) = room(r)?;
                ParentFrame::Woken { room, generation }
            }
            t => return Err(DecodeError::UnknownType(t)),
        })
    }

    fn max_len(frame_type: u8) -> usize {
        if frame_type == 0x20 {
            MAX_STATE_FRAME
        } else {
            MAX_FRAME
        }
    }
}

impl Frame for RoomHostFrame {
    fn frame_type(&self) -> u8 {
        match self {
            RoomHostFrame::Send(_) => 0x82,
            RoomHostFrame::Broadcast(_) => 0x83,
            RoomHostFrame::Kick(_) => 0x84,
            RoomHostFrame::ApiReply(_) => 0x85,
            RoomHostFrame::Hello { .. } => 0xA0,
            RoomHostFrame::RoomStarted { .. } => 0xA1,
            RoomHostFrame::RoomHibernated { .. } => 0xA2,
            RoomHostFrame::StoreAppend { .. } => 0xA3,
            RoomHostFrame::StoreBase { .. } => 0xA4,
            RoomHostFrame::RoomStopped { .. } => 0xA5,
            RoomHostFrame::HibernateRequest { .. } => 0xA6,
            RoomHostFrame::Alarm { .. } => 0xAF,
            RoomHostFrame::SleepRequest { .. } => 0xC0,
            RoomHostFrame::Stats(_) => 0xA7,
            RoomHostFrame::ReplayStart { .. } => 0xA8,
            RoomHostFrame::ReplayChunk { .. } => 0xA9,
            RoomHostFrame::ReplayEnd { .. } => 0xAA,
            RoomHostFrame::Clip { .. } => 0xAB,
            RoomHostFrame::VoiceMutes { .. } => 0xAC,
            RoomHostFrame::Query { .. } => 0xAD,
            RoomHostFrame::Handoff { .. } => 0xAE,
            RoomHostFrame::Public { .. } => 0xC1,
        }
    }

    fn encode_body(&self, w: &mut Writer<'_>) {
        match self {
            RoomHostFrame::Send(f) => f.put(w),
            RoomHostFrame::Broadcast(f) => f.put(w),
            RoomHostFrame::Kick(f) => f.put(w),
            RoomHostFrame::ApiReply(f) => f.put(w),
            RoomHostFrame::Hello {
                version,
                build,
                client_protocol,
            } => {
                w.varint(*version).string(build.as_str());
                if let Some(p) = client_protocol {
                    w.varint(*p);
                }
            }
            RoomHostFrame::RoomStarted {
                room,
                generation,
                tick_rate,
                migrated_from,
                voice_mutes,
                can_sleep,
            } => {
                put_room(w, room, *generation);
                w.u16(*tick_rate).varint(*migrated_from);
                if !voice_mutes.is_empty() || *can_sleep {
                    put_players(w, voice_mutes);
                }
                if *can_sleep {
                    w.u8(1);
                }
            }
            RoomHostFrame::RoomHibernated {
                room,
                generation,
                base,
            } => {
                put_room(w, room, *generation);
                w.bytes(base);
            }
            RoomHostFrame::StoreAppend {
                room,
                generation,
                batch: bytes,
            }
            | RoomHostFrame::StoreBase {
                room,
                generation,
                base: bytes,
            } => {
                put_room(w, room, *generation);
                w.raw(bytes);
            }
            RoomHostFrame::RoomStopped {
                room,
                generation,
                reason,
            } => {
                put_room(w, room, *generation);
                w.string(reason);
            }
            RoomHostFrame::HibernateRequest {
                room,
                generation,
                reason,
            } => {
                put_room(w, room, *generation);
                if *reason == HibernateReason::Idle {
                    w.u8(1);
                }
            }
            RoomHostFrame::Alarm {
                room,
                generation,
                at,
            } => {
                put_room(w, room, *generation);
                w.f64(at.map_or(0.0, |ms| ms as f64));
            }
            RoomHostFrame::SleepRequest { room, generation } => put_room(w, room, *generation),
            RoomHostFrame::Public {
                room,
                generation,
                public,
            } => {
                put_room(w, room, *generation);
                w.u8(u8::from(*public));
            }
            RoomHostFrame::Stats(json) => {
                w.string(json);
            }
            RoomHostFrame::ReplayStart {
                room,
                generation,
                id,
                header,
            } => {
                put_room(w, room, *generation);
                w.string(id).raw(header);
            }
            RoomHostFrame::ReplayChunk {
                room,
                generation,
                flags,
                tick,
                records,
            } => {
                put_room(w, room, *generation);
                w.u8(*flags).varint(*tick).raw(records);
            }
            RoomHostFrame::ReplayEnd { room, generation } => put_room(w, room, *generation),
            RoomHostFrame::Clip {
                room,
                generation,
                id,
                seconds,
                share,
            } => {
                put_room(w, room, *generation);
                w.string(id).u16(*seconds);
                if *share {
                    w.u8(1);
                }
            }
            RoomHostFrame::VoiceMutes {
                room,
                generation,
                players,
            } => {
                put_room(w, room, *generation);
                put_players(w, players);
            }
            RoomHostFrame::Query {
                room,
                generation,
                id,
                operation: json,
            }
            | RoomHostFrame::Handoff {
                room,
                generation,
                id,
                handoff: json,
            } => {
                put_room(w, room, *generation);
                w.varint(*id).string(json);
            }
        }
    }

    fn decode(frame_type: u8, r: &mut Reader) -> Result<Self, DecodeError> {
        Ok(match frame_type {
            0x82 => RoomHostFrame::Send(Unicast::read(r)?),
            0x83 => RoomHostFrame::Broadcast(Broadcast::read(r)?),
            0x84 => RoomHostFrame::Kick(Kick::read(r)?),
            0x85 => RoomHostFrame::ApiReply(ApiReply::read(r)?),
            0xA0 => RoomHostFrame::Hello {
                version: r.varint()?,
                build: BuildId::try_from(r.string("build")?)?,
                client_protocol: if r.remaining() > 0 {
                    Some(r.varint()?)
                } else {
                    None
                },
            },
            0xA1 => {
                let (room, generation) = room(r)?;
                RoomHostFrame::RoomStarted {
                    room,
                    generation,
                    tick_rate: r.u16()?,
                    migrated_from: r.varint()?,
                    voice_mutes: if r.remaining() > 0 {
                        players(r)?
                    } else {
                        Vec::new()
                    },
                    can_sleep: r.remaining() > 0 && bool_u8(r, "can sleep")?,
                }
            }
            0xA2 => {
                let (room, generation) = room(r)?;
                RoomHostFrame::RoomHibernated {
                    room,
                    generation,
                    base: r.bytes()?,
                }
            }
            0xA3 => {
                let (room, generation) = room(r)?;
                RoomHostFrame::StoreAppend {
                    room,
                    generation,
                    batch: r.rest(),
                }
            }
            0xA4 => {
                let (room, generation) = room(r)?;
                RoomHostFrame::StoreBase {
                    room,
                    generation,
                    base: r.rest(),
                }
            }
            0xA5 => {
                let (room, generation) = room(r)?;
                RoomHostFrame::RoomStopped {
                    room,
                    generation,
                    reason: r.string("reason")?,
                }
            }
            0xA6 => {
                let (room, generation) = room(r)?;
                let reason = match r.remaining() {
                    0 => HibernateReason::Requested,
                    _ => match r.u8()? {
                        0 => HibernateReason::Requested,
                        1 => HibernateReason::Idle,
                        _ => return Err(DecodeError::Value("hibernate reason")),
                    },
                };
                RoomHostFrame::HibernateRequest {
                    room,
                    generation,
                    reason,
                }
            }
            0xAF => {
                let (room, generation) = room(r)?;
                let at = r.f64()?;
                if !at.is_finite() || at < 0.0 {
                    return Err(DecodeError::Value("alarm"));
                }
                RoomHostFrame::Alarm {
                    room,
                    generation,
                    at: (at > 0.0).then(|| at.ceil() as u64),
                }
            }
            0xC0 => {
                let (room, generation) = room(r)?;
                RoomHostFrame::SleepRequest { room, generation }
            }
            0xC1 => {
                let (room, generation) = room(r)?;
                RoomHostFrame::Public {
                    room,
                    generation,
                    public: bool_u8(r, "public")?,
                }
            }
            0xA7 => RoomHostFrame::Stats(r.string("stats")?),
            0xA8 => {
                let (room, generation) = room(r)?;
                RoomHostFrame::ReplayStart {
                    room,
                    generation,
                    id: r.string("replay ID")?,
                    header: r.rest(),
                }
            }
            0xA9 => {
                let (room, generation) = room(r)?;
                RoomHostFrame::ReplayChunk {
                    room,
                    generation,
                    flags: r.u8()?,
                    tick: r.varint()?,
                    records: r.rest(),
                }
            }
            0xAA => {
                let (room, generation) = room(r)?;
                RoomHostFrame::ReplayEnd { room, generation }
            }
            0xAB => {
                let (room, generation) = room(r)?;
                RoomHostFrame::Clip {
                    room,
                    generation,
                    id: r.string("clip ID")?,
                    seconds: r.u16()?,
                    share: r.remaining() > 0 && bool_u8(r, "share")?,
                }
            }
            0xAC => {
                let (room, generation) = room(r)?;
                RoomHostFrame::VoiceMutes {
                    room,
                    generation,
                    players: players(r)?,
                }
            }
            0xAD => {
                let (room, generation) = room(r)?;
                RoomHostFrame::Query {
                    room,
                    generation,
                    id: r.varint()?,
                    operation: r.string("query")?,
                }
            }
            0xAE => {
                let (room, generation) = room(r)?;
                RoomHostFrame::Handoff {
                    room,
                    generation,
                    id: r.varint()?,
                    handoff: r.string("handoff")?,
                }
            }
            t => return Err(DecodeError::UnknownType(t)),
        })
    }

    fn max_len(frame_type: u8) -> usize {
        if frame_type == 0xA2 || frame_type == 0xA4 {
            MAX_STATE_FRAME
        } else {
            MAX_FRAME
        }
    }
}

#[cfg(test)]
mod tests {
    use bytes::BytesMut;

    use super::*;
    use crate::codec::{decode_frame, encode_frame};

    fn key() -> RoomKey {
        RoomKey {
            project: ProjectSlug::try_from("my-game").expect("valid slug"),
            room: RoomId::try_from("lobby").expect("valid room ID"),
        }
    }

    fn round_trip<F: Frame + Clone + PartialEq + std::fmt::Debug>(frames: Vec<F>) {
        let mut buf = BytesMut::new();
        for f in &frames {
            encode_frame(f, &mut buf).expect("frame encodes");
        }
        let mut out = Vec::new();
        while let Some(f) = decode_frame::<F>(&mut buf).expect("frame decodes") {
            out.push(f);
        }
        assert_eq!(out, frames);
        assert!(buf.is_empty());
    }

    #[test]
    fn a_room_type_follows_empty_optional_groups() {
        let frame = ParentFrame::StartRoom {
            room: key(),
            generation: Generation(1),
            base: Bytes::new(),
            log: vec![],
            join_code: None,
            max_speakers: None,
            meta: None,
            creator: None,
            room_type: Some("chat".into()),
            size: None,
            handoff: None,
            reason: None,
            max_players: None,
        };
        let mut buf = BytesMut::new();
        encode_frame(&frame, &mut buf).expect("frame encodes");
        assert!(buf.ends_with(b"\x00\x00\x00\x00\x04chat"));
    }

    #[test]
    fn max_players_follows_an_empty_room_type() {
        let frame = ParentFrame::StartRoom {
            room: key(),
            generation: Generation(1),
            base: Bytes::new(),
            log: vec![],
            join_code: None,
            max_speakers: None,
            meta: None,
            creator: None,
            room_type: None,
            max_players: Some(300),
            size: None,
            handoff: None,
            reason: None,
        };
        let mut buf = BytesMut::new();
        encode_frame(&frame, &mut buf).expect("frame encodes");
        assert!(buf.ends_with(b"\x00\x00\x00\x00\x00\xac\x02"));
    }

    #[test]
    fn room_host_socket_frames_round_trip() {
        let g = Generation(1);
        round_trip(vec![
            ParentFrame::StartRoom {
                room: key(),
                generation: g,
                base: Bytes::from_static(b"base"),
                log: vec![Bytes::from_static(b"a"), Bytes::new()],
                join_code: None,
                max_speakers: None,
                meta: None,
                creator: None,
                room_type: None,
                size: None,
                handoff: None,
                reason: None,
                max_players: None,
            },
            ParentFrame::StartRoom {
                room: key(),
                generation: g,
                base: Bytes::new(),
                log: vec![],
                join_code: Some("K7QX2M".into()),
                max_speakers: None,
                meta: None,
                creator: None,
                room_type: None,
                size: None,
                handoff: None,
                reason: None,
                max_players: None,
            },
            ParentFrame::StartRoom {
                room: key(),
                generation: g,
                base: Bytes::new(),
                log: vec![],
                join_code: None,
                max_speakers: Some(12),
                meta: None,
                creator: None,
                room_type: None,
                size: None,
                handoff: None,
                reason: None,
                max_players: None,
            },
            ParentFrame::HibernateRoom {
                room: key(),
                generation: g,
                sleep: false,
            },
            ParentFrame::HibernateRoom {
                room: key(),
                generation: g,
                sleep: true,
            },
            ParentFrame::Woken {
                room: key(),
                generation: g,
            },
            ParentFrame::StopRoom {
                room: key(),
                generation: g,
                save: true,
            },
            ParentFrame::RequestBase {
                room: key(),
                generation: g,
            },
            ParentFrame::StartRoom {
                room: key(),
                generation: g,
                base: Bytes::new(),
                log: vec![],
                join_code: None,
                max_speakers: None,
                meta: Some(r#"{"mode":"duel"}"#.into()),
                creator: Some("guest:abc".into()),
                room_type: None,
                size: None,
                handoff: None,
                reason: None,
                max_players: None,
            },
            ParentFrame::StartRoom {
                room: key(),
                generation: g,
                base: Bytes::new(),
                log: vec![],
                join_code: None,
                max_speakers: None,
                meta: None,
                creator: None,
                room_type: Some("match".into()),
                size: None,
                handoff: None,
                reason: None,
                max_players: None,
            },
            ParentFrame::StartRoom {
                room: key(),
                generation: g,
                base: Bytes::new(),
                log: vec![],
                join_code: None,
                max_speakers: None,
                meta: None,
                creator: None,
                room_type: None,
                max_players: Some(8),
                size: Some(RoomSize::Small),
                handoff: None,
                reason: None,
            },
            ParentFrame::StartRoom {
                room: key(),
                generation: g,
                base: Bytes::new(),
                log: vec![],
                join_code: Some("K7QX2M".into()),
                max_speakers: Some(12),
                meta: Some("{}".into()),
                creator: Some("alice".into()),
                room_type: Some("match".into()),
                max_players: Some(64),
                size: None,
                handoff: None,
                reason: None,
            },
            ParentFrame::StartRoom {
                room: key(),
                generation: g,
                base: Bytes::new(),
                log: vec![],
                join_code: None,
                max_speakers: None,
                meta: None,
                creator: None,
                room_type: Some("match".into()),
                max_players: Some(3),
                size: Some(RoomSize::Standard),
                handoff: Some(r#"{"lobby":"l1","players":[],"bots":[]}"#.into()),
                reason: None,
            },
            ParentFrame::HandoffReply {
                room: key(),
                generation: g,
                id: 4,
                reply: r#"{"error":"players"}"#.into(),
            },
            ParentFrame::Hello { version: 4 },
            ParentFrame::QueryReply {
                room: key(),
                generation: g,
                id: 300,
                reply: r#"{"ok":true,"result":null}"#.into(),
            },
        ]);
        round_trip(vec![
            RoomHostFrame::Hello {
                version: 1,
                build: BuildId::try_from("b1").expect("valid build"),
                client_protocol: None,
            },
            RoomHostFrame::Hello {
                version: 4,
                build: BuildId::try_from("b1").expect("valid build"),
                client_protocol: Some(3),
            },
            RoomHostFrame::RoomStarted {
                room: key(),
                generation: g,
                tick_rate: 20,
                migrated_from: 1,
                voice_mutes: Vec::new(),
                can_sleep: false,
            },
            RoomHostFrame::RoomStarted {
                room: key(),
                generation: g,
                tick_rate: 20,
                migrated_from: 0,
                voice_mutes: Vec::new(),
                can_sleep: true,
            },
            RoomHostFrame::SleepRequest {
                room: key(),
                generation: g,
            },
            RoomHostFrame::RoomStarted {
                room: key(),
                generation: g,
                tick_rate: 20,
                migrated_from: 0,
                voice_mutes: vec![PlayerId::try_from("guest:abc").expect("valid player")],
                can_sleep: false,
            },
            RoomHostFrame::VoiceMutes {
                room: key(),
                generation: g,
                players: vec![PlayerId::try_from("alice").expect("valid player")],
            },
            RoomHostFrame::VoiceMutes {
                room: key(),
                generation: g,
                players: Vec::new(),
            },
            RoomHostFrame::RoomHibernated {
                room: key(),
                generation: g,
                base: Bytes::from_static(b"state"),
            },
            RoomHostFrame::StoreAppend {
                room: key(),
                generation: g,
                batch: Bytes::from_static(b"op"),
            },
            RoomHostFrame::StoreBase {
                room: key(),
                generation: g,
                base: Bytes::from_static(b"full"),
            },
            RoomHostFrame::RoomStopped {
                room: key(),
                generation: g,
                reason: "error".into(),
            },
            RoomHostFrame::HibernateRequest {
                room: key(),
                generation: g,
                reason: HibernateReason::Requested,
            },
            RoomHostFrame::HibernateRequest {
                room: key(),
                generation: g,
                reason: HibernateReason::Idle,
            },
            RoomHostFrame::Alarm {
                room: key(),
                generation: g,
                at: Some(1_767_225_600_123),
            },
            RoomHostFrame::Alarm {
                room: key(),
                generation: g,
                at: None,
            },
            RoomHostFrame::Stats("{}".into()),
            RoomHostFrame::ReplayStart {
                room: key(),
                generation: g,
                id: "match-1".into(),
                header: Bytes::from_static(b"head"),
            },
            RoomHostFrame::ReplayChunk {
                room: key(),
                generation: g,
                flags: 1,
                tick: 300,
                records: Bytes::from_static(b"ops"),
            },
            RoomHostFrame::Clip {
                room: key(),
                generation: g,
                id: "ace".into(),
                seconds: 30,
                share: false,
            },
            RoomHostFrame::Clip {
                room: key(),
                generation: g,
                id: "final-2".into(),
                seconds: 12,
                share: true,
            },
            RoomHostFrame::ReplayEnd {
                room: key(),
                generation: g,
            },
            RoomHostFrame::Query {
                room: key(),
                generation: g,
                id: 7,
                operation: r#"{"op":"player.get","player":"ada","key":"save"}"#.into(),
            },
            RoomHostFrame::Handoff {
                room: key(),
                generation: g,
                id: 9,
                handoff: r#"{"players":[],"bots":[],"stay":true}"#.into(),
            },
            RoomHostFrame::Public {
                room: key(),
                generation: g,
                public: false,
            },
        ]);
    }

    #[test]
    fn a_handoff_follows_the_room_size_in_start_room() {
        let frame = ParentFrame::StartRoom {
            room: key(),
            generation: Generation(1),
            base: Bytes::new(),
            log: vec![],
            join_code: None,
            max_speakers: None,
            meta: None,
            creator: None,
            room_type: None,
            max_players: Some(2),
            size: Some(RoomSize::Small),
            handoff: Some("{}".into()),
            reason: None,
        };
        let mut buf = BytesMut::new();
        encode_frame(&frame, &mut buf).expect("frame encodes");
        assert!(buf.ends_with(b"\x00\x02\x00\x02{}"));
    }

    #[test]
    fn a_wake_reason_follows_an_empty_handoff_in_start_room() {
        let frame = ParentFrame::StartRoom {
            room: key(),
            generation: Generation(1),
            base: Bytes::new(),
            log: vec![],
            join_code: None,
            max_speakers: None,
            meta: None,
            creator: None,
            room_type: None,
            max_players: Some(2),
            size: Some(RoomSize::Small),
            handoff: None,
            reason: Some(WakeReason::Alarm),
        };
        let mut buf = BytesMut::new();
        encode_frame(&frame, &mut buf).expect("frame encodes");
        assert!(buf.ends_with(b"\x00\x02\x00\x00\x02"));
        round_trip(vec![frame]);
    }

    #[test]
    fn only_a_shared_clip_carries_the_share_byte() {
        let clip = |share| {
            let mut buf = BytesMut::new();
            encode_frame(
                &RoomHostFrame::Clip {
                    room: key(),
                    generation: Generation(3),
                    id: "ace".into(),
                    seconds: 30,
                    share,
                },
                &mut buf,
            )
            .expect("frame encodes");
            buf
        };
        assert!(clip(false).ends_with(b"ace\x1e\x00"));
        assert!(clip(true).ends_with(b"ace\x1e\x00\x01"));
    }

    #[test]
    fn a_room_that_can_sleep_says_so_after_an_empty_list_of_mutes() {
        let started = |can_sleep| {
            let mut buf = BytesMut::new();
            encode_frame(
                &RoomHostFrame::RoomStarted {
                    room: key(),
                    generation: Generation(3),
                    tick_rate: 20,
                    migrated_from: 0,
                    voice_mutes: Vec::new(),
                    can_sleep,
                },
                &mut buf,
            )
            .expect("frame encodes");
            buf
        };
        assert!(started(false).ends_with(b"\x03\x14\x00\x00"));
        assert!(started(true).ends_with(b"\x03\x14\x00\x00\x00\x01"));
    }

    #[test]
    fn a_requested_hibernation_keeps_the_version_7_layout() {
        let encode = |reason| {
            let mut buf = BytesMut::new();
            encode_frame(
                &RoomHostFrame::HibernateRequest {
                    room: key(),
                    generation: Generation(3),
                    reason,
                },
                &mut buf,
            )
            .expect("frame encodes");
            buf
        };
        let requested = encode(HibernateReason::Requested);
        let idle = encode(HibernateReason::Idle);
        assert!(requested.ends_with(b"lobby\x03"));
        assert_eq!(&idle[4..], [&requested[4..], &[1][..]].concat());
    }

    #[test]
    fn a_query_is_its_room_then_its_request_id_then_the_operation() {
        let mut buf = BytesMut::new();
        encode_frame(
            &RoomHostFrame::Query {
                room: key(),
                generation: Generation(2),
                id: 200,
                operation: "{}".into(),
            },
            &mut buf,
        )
        .expect("encodes");
        let mut body = vec![0xAD, 7];
        body.extend_from_slice(b"my-game");
        body.push(5);
        body.extend_from_slice(b"lobby");
        body.extend_from_slice(&[2, 0xC8, 0x01, 2]);
        body.extend_from_slice(b"{}");
        let mut expected = (body.len() as u32).to_le_bytes().to_vec();
        expected.extend_from_slice(&body);
        assert_eq!(&buf[..], &expected[..]);
    }

    #[test]
    fn state_frames_may_exceed_the_normal_limit() {
        let mut buf = BytesMut::new();
        buf.extend_from_slice(&((MAX_FRAME + 1) as u32).to_le_bytes());
        buf.extend_from_slice(&[0xA4]);
        assert!(
            decode_frame::<RoomHostFrame>(&mut buf)
                .expect("within the state limit")
                .is_none()
        );
        let mut buf = BytesMut::new();
        buf.extend_from_slice(&((MAX_FRAME + 1) as u32).to_le_bytes());
        buf.extend_from_slice(&[0xA3]);
        assert!(decode_frame::<RoomHostFrame>(&mut buf).is_err());
    }

    #[test]
    fn connection_zero_is_rejected_where_a_connection_is_required() {
        let mut body = BytesMut::new();
        body.extend_from_slice(&[0x84, 1, b'p', 1, b'r', 1, 0]);
        let mut buf = BytesMut::new();
        buf.extend_from_slice(&(body.len() as u32).to_le_bytes());
        buf.extend_from_slice(&body);
        assert!(matches!(
            decode_frame::<RoomHostFrame>(&mut buf),
            Err(DecodeError::Value("connection"))
        ));
    }
}
