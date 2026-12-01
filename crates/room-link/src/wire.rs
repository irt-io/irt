use crate::codec::{DecodeError, Reader, Writer};
use crate::ids::*;

pub fn put_key(w: &mut Writer<'_>, key: &RoomKey) {
    w.string(key.project.as_str()).string(key.room.as_str());
}

pub fn put_room(w: &mut Writer<'_>, key: &RoomKey, generation: Generation) {
    put_key(w, key);
    w.varint(generation.0);
}

pub fn key(r: &mut Reader) -> Result<RoomKey, DecodeError> {
    Ok(RoomKey {
        project: ProjectSlug::try_from(r.string("project")?)?,
        room: RoomId::try_from(r.string("room ID")?)?,
    })
}

pub fn room(r: &mut Reader) -> Result<(RoomKey, Generation), DecodeError> {
    let k = key(r)?;
    Ok((k, Generation(r.varint()?)))
}

pub fn put_players(w: &mut Writer<'_>, players: &[PlayerId]) {
    w.varint(players.len() as u64);
    for p in players {
        w.string(p.as_str());
    }
}

pub fn players(r: &mut Reader) -> Result<Vec<PlayerId>, DecodeError> {
    let count = r.varint()?;
    let mut out = Vec::with_capacity(capacity(count, r));
    for _ in 0..count {
        out.push(PlayerId::try_from(r.string("player")?)?);
    }
    Ok(out)
}

pub fn connection(r: &mut Reader) -> Result<ConnectionId, DecodeError> {
    match r.varint()? {
        0 => Err(DecodeError::Value("connection")),
        c => Ok(ConnectionId(c)),
    }
}

pub fn bool_u8(r: &mut Reader, field: &'static str) -> Result<bool, DecodeError> {
    match r.u8()? {
        0 => Ok(false),
        1 => Ok(true),
        _ => Err(DecodeError::Value(field)),
    }
}

// Bounds a count read from the wire by the bytes left, so a forged count can't force a large allocation.
pub fn capacity(count: u64, r: &Reader) -> usize {
    usize::try_from(count)
        .unwrap_or(usize::MAX)
        .min(r.remaining())
}
