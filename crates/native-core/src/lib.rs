mod host;
pub mod protocol;
mod room;
pub mod schema;
#[cfg(target_arch = "wasm32")]
mod wasm;
mod world;

pub use host::{Host, ROOM_HOST_VERSION, STATS_INTERVAL};
pub use protocol::CLIENT_PROTOCOL;
pub use room::{HANDOFF_DEADLINE, MAX_STATUS, PRESENCE_GRACE, RESUME_WAIT, Time};
pub use world::{OWN_HOLD, SizeLimits};

/// Milliseconds on a monotonic clock, for tick profiles only: the room's own time is the one
/// its shell passes in.
#[cfg(not(target_arch = "wasm32"))]
fn profile_ms() -> f64 {
    static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    START
        .get_or_init(std::time::Instant::now)
        .elapsed()
        .as_secs_f64()
        * 1000.0
}

#[cfg(target_arch = "wasm32")]
use wasm::profile_ms;
