use std::fmt;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("invalid {kind}: {value:?}")]
pub struct InvalidId {
    pub kind: &'static str,
    pub value: String,
}

macro_rules! string_id {
    ($name:ident, $kind:literal, $valid:expr) => {
        #[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(try_from = "String", into = "String")]
        pub struct $name(String);

        impl $name {
            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl TryFrom<String> for $name {
            type Error = InvalidId;

            fn try_from(value: String) -> Result<Self, InvalidId> {
                let valid: fn(&str) -> bool = $valid;
                if valid(&value) {
                    Ok(Self(value))
                } else {
                    Err(InvalidId { kind: $kind, value })
                }
            }
        }

        impl TryFrom<&str> for $name {
            type Error = InvalidId;

            fn try_from(value: &str) -> Result<Self, InvalidId> {
                Self::try_from(value.to_owned())
            }
        }

        impl std::str::FromStr for $name {
            type Err = InvalidId;

            fn from_str(value: &str) -> Result<Self, InvalidId> {
                Self::try_from(value.to_owned())
            }
        }

        impl From<$name> for String {
            fn from(id: $name) -> String {
                id.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }
    };
}

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

// A slug is a DNS label on the user content domain, and never shaped like a project ID, since
// object storage keys name a project by either.
string_id!(ProjectSlug, "project slug", |s| {
    (1..=63).contains(&s.len())
        && s.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !s.starts_with('-')
        && !s.ends_with('-')
        && ProjectId::try_from(s).is_err()
});

// The control server's project UUIDs, lowercase and hyphenated as Postgres prints them, which
// name a project in object keys.
string_id!(ProjectId, "project ID", |s| {
    s.len() == 36
        && s.char_indices().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_digit() || ('a'..='f').contains(&c),
        })
});

string_id!(RoomId, "room ID", |s| {
    (1..=64).contains(&s.len()) && s.chars().all(is_token_char)
});

/// Whether `id` is a valid replay or clip ID: 1 to 64 of `[A-Za-z0-9_-]`, as room IDs are, so
/// it's safe in an object key.
pub fn valid_replay_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.chars().all(is_token_char)
}

// Build IDs name directories on the host, so they never contain a path separator or "..".
string_id!(BuildId, "build ID", |s| {
    (1..=64).contains(&s.len())
        && s.chars().all(|c| is_token_char(c) || c == '.')
        && !s.starts_with('.')
});

string_id!(PlayerId, "player ID", |s| (1..=134).contains(&s.len()));

/// The prefix of a room's bots' player IDs, which no player token may have.
pub const BOT_PREFIX: &str = "bot:";

string_id!(HostId, "host ID", |s| {
    (1..=64).contains(&s.len()) && s.chars().all(|c| is_token_char(c) || c == '.')
});

string_id!(RouterId, "router ID", |s| {
    (1..=64).contains(&s.len()) && s.chars().all(|c| is_token_char(c) || c == '.')
});

macro_rules! number_id {
    ($name:ident) => {
        #[derive(
            Debug,
            Clone,
            Copy,
            PartialEq,
            Eq,
            Hash,
            PartialOrd,
            Ord,
            Default,
            Serialize,
            Deserialize,
        )]
        #[serde(transparent)]
        pub struct $name(pub u64);

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                self.0.fmt(f)
            }
        }
    };
}

number_id!(Generation);
number_id!(ConnectionId);
number_id!(RequestId);

impl Generation {
    pub fn next(self) -> Generation {
        Generation(self.0 + 1)
    }
}

/// A room, named by project and room ID.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct RoomKey {
    pub project: ProjectSlug,
    pub room: RoomId,
}

impl fmt::Display for RoomKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}/{}", self.project, self.room)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RoomSize {
    Small,
    Standard,
    Large,
    ExtraLarge,
}

impl RoomSize {
    pub fn to_u8(self) -> u8 {
        match self {
            RoomSize::Small => 0,
            RoomSize::Standard => 1,
            RoomSize::Large => 2,
            RoomSize::ExtraLarge => 3,
        }
    }

    pub fn from_u8(v: u8) -> Option<RoomSize> {
        Some(match v {
            0 => RoomSize::Small,
            1 => RoomSize::Standard,
            2 => RoomSize::Large,
            3 => RoomSize::ExtraLarge,
            _ => return None,
        })
    }

    /// Connections a room of this size accepts. Extra large is what one core holds in a crowded room.
    pub fn connection_limit(self) -> usize {
        match self {
            RoomSize::Small | RoomSize::Standard => 64,
            RoomSize::Large => 256,
            RoomSize::ExtraLarge => 512,
        }
    }

    /// How many players a room of this size takes: its connection limit, or its `maxPlayers`
    /// below it.
    pub fn capacity(self, max_players: Option<u32>) -> usize {
        let limit = self.connection_limit();
        max_players.map_or(limit, |n| limit.min(n as usize))
    }

    /// Bytes a second the router may send a room's connections before the room is over its
    /// outgoing traffic budget. Provisional until room sizes are measured.
    pub fn traffic_budget(self) -> u64 {
        const MB: u64 = 1024 * 1024;
        match self {
            RoomSize::Small => MB,
            RoomSize::Standard => 16 * MB,
            RoomSize::Large => 64 * MB,
            RoomSize::ExtraLarge => 256 * MB,
        }
    }

    /// Room state bytes a room of this size holds, so its state and the encoded copy a checkpoint
    /// makes fit the heap its reservation brings.
    pub fn max_room_state(self) -> usize {
        const MB: usize = 1024 * 1024;
        match self {
            RoomSize::Small | RoomSize::Standard => 8 * MB,
            RoomSize::Large => 16 * MB,
            RoomSize::ExtraLarge => 32 * MB,
        }
    }

    /// The largest base a room may save. Its room host refuses the writes that would grow room
    /// state past `max_room_state`, but not growth they don't count, such as a migration, so a
    /// base may run an eighth over.
    pub fn room_state_ceiling(self) -> usize {
        self.max_room_state() + self.max_room_state() / 8
    }

    /// The most base and log the host daemon holds for a room before stopping it: twice the
    /// limit, kept small enough that a `start-room` carrying them fits its frame.
    pub fn max_stored_state(self) -> usize {
        (2 * self.max_room_state()).min(crate::MAX_STATE_FRAME - 2 * 1024 * 1024)
    }

    /// Reservation units: what placement fits into a host's capacity. A unit is a quarter of
    /// a room host's one core, so no room reserves more than a room host can run.
    pub fn reservation(self) -> u64 {
        match self {
            RoomSize::Small => 0,
            RoomSize::Standard => 1,
            RoomSize::Large => 2,
            RoomSize::ExtraLarge => 4,
        }
    }
}

impl fmt::Display for RoomSize {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            RoomSize::Small => "small",
            RoomSize::Standard => "standard",
            RoomSize::Large => "large",
            RoomSize::ExtraLarge => "extra-large",
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn room_ids_follow_the_contract() {
        assert!(RoomId::try_from("abc_DEF-123").is_ok());
        assert!(RoomId::try_from("").is_err());
        assert!(RoomId::try_from("a/b").is_err());
        assert!(RoomId::try_from("x".repeat(65)).is_err());
    }

    #[test]
    fn build_ids_cannot_escape_a_directory() {
        assert!(BuildId::try_from("b1.2").is_ok());
        assert!(BuildId::try_from("..").is_err());
        assert!(BuildId::try_from("a/b").is_err());
    }

    #[test]
    fn project_ids_are_lowercase_hyphenated_uuids() {
        assert!(ProjectId::try_from("0b5f3c1e-8f2a-4d6b-9c3e-1a2b3c4d5e6f").is_ok());
        assert!(ProjectId::try_from("0B5F3C1E-8F2A-4D6B-9C3E-1A2B3C4D5E6F").is_err());
        assert!(ProjectId::try_from("0b5f3c1e8f2a4d6b9c3e1a2b3c4d5e6f").is_err());
        assert!(ProjectId::try_from("my-game").is_err());
    }

    #[test]
    fn slugs_are_dns_labels() {
        assert!(ProjectSlug::try_from("my-game").is_ok());
        assert!(ProjectSlug::try_from("My-game").is_err());
        assert!(ProjectSlug::try_from("-game").is_err());
        assert!(ProjectSlug::try_from("ab5f3c1e-8f2a-4d6b-9c3e-1a2b3c4d5e6f").is_err());
    }
}
