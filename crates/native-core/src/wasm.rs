//! The module's ABI, for `packages/room/src/native-host.ts`. Its frames are the room host
//! socket's, laid out as on the socket: the JavaScript side plays the shell, sending the
//! parent's frames in and taking the room host's out. Times are milliseconds as `f64`.
//!
//! Each call that takes frames or runs rooms replaces the output with the frames it produced,
//! and returns 0, or 1 with a message as the output. A panic traps, and its message stays
//! readable through `irt_panic`.

use std::cell::RefCell;
use std::time::Duration;

use bytes::BytesMut;
use irt_room_link::{ParentFrame, RoomHostFrame, decode_frame, encode_frame};

use crate::host::Host;
use crate::room::Time;
use crate::schema::Types;

thread_local! {
    static HOST: RefCell<Option<Host>> = const { RefCell::new(None) };
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static PANIC: RefCell<String> = const { RefCell::new(String::new()) };
}

#[link(wasm_import_module = "irt")]
unsafe extern "C" {
    /// A monotonic clock in milliseconds, for tick profiles.
    fn clock_ms() -> f64;
}

pub(crate) fn profile_ms() -> f64 {
    // SAFETY: the import takes nothing and returns a number.
    unsafe { clock_ms() }
}

/// Space for `len` bytes the caller writes input into, freed by the call it passes it to.
#[unsafe(no_mangle)]
pub extern "C" fn irt_alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len);
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

/// Takes back input from `irt_alloc` of `len` bytes.
fn input(ptr: *mut u8, len: usize) -> Vec<u8> {
    // SAFETY: the caller passes a buffer irt_alloc made for `len` bytes and filled, and gives
    // it up.
    unsafe { Vec::from_raw_parts(ptr, len, len) }
}

/// Starts the host with a build manifest's JSON, `irt-build.json`, whose native types it
/// serves. Fails with the first type it can't serve.
#[unsafe(no_mangle)]
pub extern "C" fn irt_start(ptr: *mut u8, len: usize) -> u32 {
    std::panic::set_hook(Box::new(|info| {
        PANIC.with_borrow_mut(|p| *p = info.to_string());
    }));
    let manifest = input(ptr, len);
    let types = match Types::parse(&manifest).and_then(|t| t.check().map(|()| t)) {
        Ok(t) => t,
        Err(reason) => return fail(&reason),
    };
    HOST.set(Some(Host::new(types, None)));
    OUTPUT.with_borrow_mut(Vec::clear);
    0
}

/// Handles the parent's frames in the input, at monotonic time `now` and wall time `wall`.
#[unsafe(no_mangle)]
pub extern "C" fn irt_handle(ptr: *mut u8, len: usize, now: f64, wall: f64) -> u32 {
    let mut buf = BytesMut::from(&input(ptr, len)[..]);
    let t = time(now, wall);
    run(|host, out| {
        while let Some(frame) = decode_frame::<ParentFrame>(&mut buf).map_err(|e| e.to_string())? {
            host.handle(frame, t, out);
        }
        if buf.is_empty() {
            Ok(())
        } else {
            Err("the input ends inside a frame".to_owned())
        }
    })
}

/// Runs the room timers due at `now`.
#[unsafe(no_mangle)]
pub extern "C" fn irt_run(now: f64, wall: f64) -> u32 {
    run(|host, out| {
        host.run_timers(time(now, wall), out);
        Ok(())
    })
}

/// Makes the `stats` frame, which the shell asks for every STATS_INTERVAL.
#[unsafe(no_mangle)]
pub extern "C" fn irt_stats() -> u32 {
    run(|host, out| {
        host.stats(out);
        Ok(())
    })
}

/// When `irt_run` next has something to do, or -1 for never.
#[unsafe(no_mangle)]
pub extern "C" fn irt_next_timer() -> f64 {
    HOST.with_borrow(|h| {
        h.as_ref()
            .and_then(Host::next_timer)
            .map_or(-1.0, |at| at.as_secs_f64() * 1000.0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn irt_output() -> *const u8 {
    OUTPUT.with_borrow(|o| o.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn irt_output_len() -> usize {
    OUTPUT.with_borrow(Vec::len)
}

/// The message of the panic that trapped, as UTF-8 at `irt_output` once this returns its length.
#[unsafe(no_mangle)]
pub extern "C" fn irt_panic() -> usize {
    let message = PANIC.with_borrow(Clone::clone);
    OUTPUT.with_borrow_mut(|o| {
        o.clear();
        o.extend_from_slice(message.as_bytes());
        o.len()
    })
}

fn time(now: f64, wall: f64) -> Time {
    Time {
        now: Duration::from_secs_f64(now.max(0.0) / 1000.0),
        wall_ms: wall,
    }
}

fn run(f: impl FnOnce(&mut Host, &mut Vec<RoomHostFrame>) -> Result<(), String>) -> u32 {
    let mut frames = Vec::new();
    let result = HOST.with_borrow_mut(|h| match h {
        Some(host) => f(host, &mut frames),
        None => Err("irt_start hasn't run".to_owned()),
    });
    if let Err(reason) = result {
        return fail(&reason);
    }
    let mut buf = BytesMut::new();
    for frame in &frames {
        if let Err(e) = encode_frame(frame, &mut buf) {
            return fail(&e.to_string());
        }
    }
    OUTPUT.with_borrow_mut(|o| {
        o.clear();
        o.extend_from_slice(&buf);
    });
    0
}

fn fail(reason: &str) -> u32 {
    OUTPUT.with_borrow_mut(|o| {
        o.clear();
        o.extend_from_slice(reason.as_bytes());
    });
    1
}
