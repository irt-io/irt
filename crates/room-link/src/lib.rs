mod codec;
mod frames;
mod ids;
/// Field layouts the room host socket's frames share with the router link's.
pub mod wire;

pub use codec::{DecodeError, Frame, Reader, Writer, decode_frame, encode_frame, encode_with};
pub use frames::*;
pub use ids::*;

/// The newest room host socket version this build speaks.
pub const ROOM_HOST_VERSION: u64 = 14;

/// The link and room host socket version from which `open` carries the whole 64-bit schema hash;
/// to a peer before it, `open` goes as `Open::v10`.
pub const WIDE_HASH_VERSION: u64 = 11;

/// The room host socket version from which `open` carries a handoff's `Arrival`.
pub const ARRIVAL_VERSION: u64 = 12;

/// The room host socket version from which `open` carries the client's network and a room host
/// sends `network-ban`.
pub const NETWORK_VERSION: u64 = 12;

/// The room host socket version from which `start-room` carries the room's `previous`.
pub const PREVIOUS_VERSION: u64 = 13;

/// The room host socket version from which a room host sends `room-refused`.
pub const REFUSED_VERSION: u64 = 14;

/// The name of a build's default room type, which a record and `start-room` leave out.
pub const DEFAULT_ROOM_TYPE: &str = "default";

/// The oldest room host version a parent accepts. The room hosts are the platform's: the room
/// SDK's, which ships with the agent and host daemon, and the native one, which speaks an older
/// version. A parent accepts any version from this one up and speaks the lower of its own and
/// the room host's.
pub const MIN_ROOM_HOST_VERSION: u64 = 10;

/// The version a room host socket speaks: the lower of ours and the room host's, or None when
/// the room host's is too old. The room host is told it in `parent-hello`.
pub fn room_host_version(peer: u64) -> Option<u64> {
    (peer >= MIN_ROOM_HOST_VERSION).then_some(peer.min(ROOM_HOST_VERSION))
}

/// Largest frame, counting the type byte, except the frames that carry room state.
pub const MAX_FRAME: usize = 16 * 1024 * 1024;

/// Largest `start-room`, `room-hibernated` or `store-base` frame.
pub const MAX_STATE_FRAME: usize = 40 * 1024 * 1024;

/// Largest client or room message payload, in bytes.
pub const MAX_MESSAGE: usize = 64 * 1024;

/// Payload flag: the payload arrived as, or should go as, a datagram.
pub const FLAG_UNRELIABLE: u8 = 1;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn room_host_sockets_speak_the_lower_version_and_refuse_ones_too_old() {
        assert_eq!(
            room_host_version(MIN_ROOM_HOST_VERSION),
            Some(MIN_ROOM_HOST_VERSION)
        );
        assert_eq!(
            room_host_version(ROOM_HOST_VERSION + 3),
            Some(ROOM_HOST_VERSION)
        );
        assert_eq!(room_host_version(MIN_ROOM_HOST_VERSION - 1), None);
    }
}
