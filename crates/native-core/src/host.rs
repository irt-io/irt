use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::time::Duration;

use irt_room_link::{
    DEFAULT_ROOM_TYPE, Generation, ParentFrame, RoomHostFrame, RoomId, RoomKey, RoomSize,
};

use crate::protocol::Malformed;
use crate::room::{Room, Time};
use crate::schema::Types;

/// The room host socket version the native room host speaks.
pub const ROOM_HOST_VERSION: u64 = 11;
/// How often the room host sends `stats` while it has rooms ticking.
pub const STATS_INTERVAL: Duration = Duration::from_secs(1);
/// Tick samples a stats window's percentiles are over.
const PROFILE_SAMPLES: usize = 256;

/// The rooms of one native room host, as frames from its parent drive them. It does no I/O:
/// its shell reads the parent's frames, keeps the time, and writes what each step returns.
pub struct Host {
    rooms: HashMap<RoomKey, Slot>,
    /// Room timers; an entry whose time isn't its room's `scheduled` is stale and skipped.
    timers: BinaryHeap<Reverse<(Duration, RoomKey, Generation)>>,
    types: Types,
    /// A room ID whose rooms panic on every client message, so tests can check that a
    /// panicking room stops alone.
    panic_room: Option<RoomId>,
}

struct Slot {
    room: Room,
    /// The earliest timer queued for the room that hasn't fired.
    scheduled: Option<Duration>,
}

impl Host {
    pub fn new(types: Types, panic_room: Option<RoomId>) -> Host {
        Host {
            rooms: HashMap::new(),
            timers: BinaryHeap::new(),
            types,
            panic_room,
        }
    }

    /// When `run_timers` next has something to do.
    pub fn next_timer(&self) -> Option<Duration> {
        self.timers.peek().map(|Reverse((at, _, _))| *at)
    }

    /// Handles a frame from the parent after the handshake, which is the shell's.
    pub fn handle(&mut self, frame: ParentFrame, t: Time, out: &mut Vec<RoomHostFrame>) {
        match frame {
            ParentFrame::StartRoom {
                room,
                generation,
                base,
                log,
                max_speakers,
                room_type,
                size,
                ..
            } => {
                if let Some(running) = self.rooms.get(&room) {
                    tracing::error!(
                        %room,
                        %generation,
                        running = %running.room.generation(),
                        "start-room for a room already running; ignored"
                    );
                    return;
                }
                let name = room_type.as_deref().unwrap_or(DEFAULT_ROOM_TYPE);
                // A room's first base replaces the one it woke from and the log, as a room
                // host's does.
                let started = self.types.get(name).and_then(|schema| {
                    let size = size.or(schema.size).unwrap_or(RoomSize::Standard);
                    let key = room.clone();
                    catch_unwind(AssertUnwindSafe(|| {
                        let r = Room::new(
                            key,
                            generation,
                            max_speakers,
                            t.now,
                            schema,
                            size,
                            base,
                            &log,
                        )?;
                        let base = r.base(t);
                        Ok((r, base))
                    }))
                    .map_err(|panic| format!("the room panicked: {}", panic_reason(&*panic)))
                    .and_then(|r| {
                        r.map_err(|e: Malformed| format!("its room state is malformed: {}", e.0))
                    })
                });
                let (r, base) = match started {
                    Ok(r) => r,
                    Err(reason) => {
                        tracing::error!(%room, %generation, reason, "room failed to start");
                        out.push(RoomHostFrame::RoomStopped {
                            room,
                            generation,
                            reason,
                        });
                        return;
                    }
                };
                let tick_rate = r.tick_rate();
                let deadline = r.deadline();
                self.rooms.insert(
                    room.clone(),
                    Slot {
                        room: r,
                        scheduled: None,
                    },
                );
                self.schedule(&room, generation, deadline);
                out.push(RoomHostFrame::RoomStarted {
                    room: room.clone(),
                    generation,
                    tick_rate,
                    migrated_from: 0,
                    voice_mutes: Vec::new(),
                    can_sleep: false,
                });
                // A room without entity kinds has nothing to save until it hibernates.
                if !base.is_empty() {
                    out.push(RoomHostFrame::StoreBase {
                        room,
                        generation,
                        base,
                    });
                }
            }
            ParentFrame::Open(open) => {
                let (room, generation) = (open.room.clone(), open.generation);
                self.step(&room, generation, out, |r, out| r.open(open, t, out));
            }
            ParentFrame::Data(data) => {
                let panics = self.panic_room.as_ref() == Some(&data.room.room);
                self.step(&data.room, data.generation, out, |r, out| {
                    assert!(!panics, "panic injected for a test");
                    r.receive(data.connection, data.payload, t, out);
                });
            }
            ParentFrame::Close(close) => {
                self.step(&close.room, close.generation, out, |r, out| {
                    r.close(close.connection, close.code, t, out);
                });
            }
            ParentFrame::Api(api) => {
                self.step(&api.room, api.generation, out, |r, out| {
                    r.api(api.request, &api.call, t, out);
                });
            }
            ParentFrame::HibernateRoom {
                room, generation, ..
            } => {
                if let Some(base) = self.step(&room, generation, out, |r, _| r.base(t)) {
                    self.rooms.remove(&room);
                    out.push(RoomHostFrame::RoomHibernated {
                        room,
                        generation,
                        base,
                    });
                }
            }
            ParentFrame::StopRoom {
                room,
                generation,
                save,
            } => {
                let base = self.step(&room, generation, out, |r, _| save.then(|| r.base(t)));
                if let Some(base) = base {
                    self.rooms.remove(&room);
                    if let Some(base) = base {
                        out.push(RoomHostFrame::StoreBase {
                            room: room.clone(),
                            generation,
                            base,
                        });
                    }
                    out.push(RoomHostFrame::RoomStopped {
                        room,
                        generation,
                        reason: "stopped".to_owned(),
                    });
                }
            }
            ParentFrame::RequestBase { room, generation } => {
                if let Some(base) = self.step(&room, generation, out, |r, _| r.base(t)) {
                    out.push(RoomHostFrame::StoreBase {
                        room,
                        generation,
                        base,
                    });
                }
            }
            ParentFrame::HandoffReply {
                room,
                generation,
                id,
                reply,
            } => {
                self.step(&room, generation, out, |r, out| {
                    r.handoff_reply(id, &reply, t, out);
                });
            }
            // Native rooms send no data service queries, so a reply answers nothing.
            ParentFrame::Hello { .. }
            | ParentFrame::QueryReply { .. }
            | ParentFrame::Woken { .. } => {}
        }
    }

    /// Sends `stats` for the rooms that tick: each room's tick profile, and the clamps and tick
    /// overruns of all of them, which the host daemon counts.
    pub fn stats(&mut self, out: &mut Vec<RoomHostFrame>) {
        let (mut clamps, mut overruns) = (0, 0);
        let mut rooms = Vec::new();
        for (key, slot) in &mut self.rooms {
            let Some(s) = slot.room.take_stats() else {
                continue;
            };
            clamps += s.clamps;
            overruns += s.overruns;
            rooms.push(serde_json::json!({
                "project": key.project.as_str(),
                "id": key.room.as_str(),
                "generation": slot.room.generation().0,
                "tickRate": slot.room.tick_rate(),
                "profile": { "tick": profile(s.tick_ms) },
            }));
        }
        if rooms.is_empty() {
            return;
        }
        let json = serde_json::json!({
            "window": STATS_INTERVAL.as_millis() as u64,
            "rooms": rooms,
            "native": { "clamps": clamps, "tickOverruns": overruns },
        });
        out.push(RoomHostFrame::Stats(json.to_string()));
    }

    fn schedule(&mut self, room: &RoomKey, generation: Generation, at: Option<Duration>) {
        let Some(slot) = self.rooms.get_mut(room) else {
            return;
        };
        if let Some(at) = at
            && slot.scheduled.is_none_or(|s| at < s)
        {
            slot.scheduled = Some(at);
            self.timers.push(Reverse((at, room.clone(), generation)));
        }
    }

    /// Runs the room timers due at `t.now`.
    pub fn run_timers(&mut self, t: Time, out: &mut Vec<RoomHostFrame>) {
        while let Some(Reverse((at, _, _))) = self.timers.peek()
            && *at <= t.now
        {
            let Some(Reverse((at, room, generation))) = self.timers.pop() else {
                break;
            };
            let Some(slot) = self.rooms.get_mut(&room) else {
                continue;
            };
            if slot.room.generation() != generation || slot.scheduled != Some(at) {
                continue;
            }
            slot.scheduled = None;
            self.step(&room, generation, out, |r, out| r.run_due(t, out));
        }
    }

    /// Runs one step of a room, if it runs at that generation, and returns what the step did. A
    /// room that panics stops with `room-stopped`, and its output from the step is dropped.
    fn step<R>(
        &mut self,
        room: &RoomKey,
        generation: Generation,
        out: &mut Vec<RoomHostFrame>,
        f: impl FnOnce(&mut Room, &mut Vec<RoomHostFrame>) -> R,
    ) -> Option<R> {
        let slot = self.rooms.get_mut(room)?;
        if slot.room.generation() != generation {
            return None;
        }
        let mut frames = Vec::new();
        // The room is dropped on a panic, so no broken invariant of it is seen again. In wasm a
        // panic aborts instead, and the module's host stops every room.
        let result = catch_unwind(AssertUnwindSafe(|| f(&mut slot.room, &mut frames)));
        match result {
            Ok(r) => {
                out.append(&mut frames);
                let at = slot.room.deadline();
                self.schedule(room, generation, at);
                Some(r)
            }
            Err(panic) => {
                let reason = panic_reason(&*panic);
                tracing::error!(%room, %generation, reason, "room panicked");
                self.rooms.remove(room);
                out.push(RoomHostFrame::RoomStopped {
                    room: room.clone(),
                    generation,
                    reason: format!("the room panicked: {reason}"),
                });
                None
            }
        }
    }
}

fn panic_reason(panic: &(dyn std::any::Any + Send)) -> String {
    panic
        .downcast_ref::<&str>()
        .map(|s| (*s).to_owned())
        .or_else(|| panic.downcast_ref::<String>().cloned())
        .unwrap_or_default()
}

/// A phase's profile as `stats` gives it, over the last PROFILE_SAMPLES samples. Native rooms
/// time only their whole tick, so a phase's own time is all of it.
fn profile(mut ms: Vec<f64>) -> serde_json::Value {
    let count = ms.len();
    let total = ms.iter().fold(0.0, |sum, t| sum + t);
    let recent = ms.split_off(count.saturating_sub(PROFILE_SAMPLES));
    let mut sorted = recent;
    sorted.sort_by(f64::total_cmp);
    let at = |q: f64| {
        sorted
            .get(((sorted.len() as f64 * q) as usize).min(sorted.len().saturating_sub(1)))
            .copied()
            .unwrap_or(0.0)
    };
    serde_json::json!({
        "count": count,
        "total": total,
        "self": total,
        "p50": at(0.5),
        "p95": at(0.95),
        "max": sorted.last().copied().unwrap_or(0.0),
    })
}
