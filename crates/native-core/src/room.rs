use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use irt_room_link::{
    ApiReply, BOT_PREFIX, Broadcast, ConnectionId, FLAG_UNRELIABLE, Generation, Kick, MAX_MESSAGE,
    Open, RequestId, RoomHostFrame, RoomKey, RoomSize, Unicast,
};
use serde_json::value::RawValue;

use crate::protocol::{
    self, ClientMessage, FIRST_ENTITY_ID, Malformed, PART_END, PART_RESET, PART_RESUME, PRIVATE_ID,
    PRIVATE_KIND, PresenceChange, SHARED_ID, SHARED_KIND,
};
use crate::schema::Schema;
use crate::world::{self, Caller, Flushed, SizeLimits, World};

mod lobby;

pub use lobby::HANDOFF_DEADLINE;

/// How long a player's presence stays, marked not connected, after its last connection drops.
pub const PRESENCE_GRACE: Duration = Duration::from_secs(10);
/// The close code of a client that left with `leave()`, whose presence ends at once.
const LEFT: u16 = 1000;
/// The largest presence status a player may write, as JSON in UTF-8 bytes.
pub const MAX_STATUS: usize = 64;
/// How long the room waits for a reconnecting client's `resume` before sending it everything.
pub const RESUME_WAIT: Duration = Duration::from_secs(2);
/// How often a native room whose entities change sends a new base, which keeps its log short.
const BASE_INTERVAL: Duration = Duration::from_secs(30);
const MAX_PRESENCE: usize = 1024;
const MAX_PRESENCE_NAME: usize = 64;
const PEERS_INTERVAL: Duration = Duration::from_millis(250);
const MAX_PEERS: usize = 256;

const VERSION_UNSUPPORTED: u16 = 4000;
const ROOM_FULL: u16 = 4003;
const SCHEMA_MISMATCH: u16 = 4004;
// The router closes a kicked connection with 4006 unless the kick says 4003, 4004 or 4014, so
// a client the room refuses gets 4006 rather than 4005.
const KICKED: u16 = 4006;

/// The time a room step runs at: the host's monotonic clock, and its wall clock for `pong`.
#[derive(Debug, Clone, Copy)]
pub struct Time {
    pub now: Duration,
    pub wall_ms: f64,
}

/// One native room. It sends each message on to the other connections, and keeps presence and
/// the leader. Without entity kinds it runs no tick, flushing what changed after each event,
/// and saves an empty room state; its state updates carry the tick its elapsed time gives at its
/// tick rate. With entity kinds it also has a world, and flushes only at its ticks.
pub struct Room {
    key: RoomKey,
    generation: Generation,
    started: Duration,
    tick_rate: u16,
    max_speakers: usize,
    max_connections: usize,
    schema_hash: u64,
    presence_kind: u64,
    /// In the order they opened, so the first is the earliest connected.
    conns: Vec<Conn>,
    /// In the order players joined, as the TypeScript runtime lists them.
    presence: Vec<Presence>,
    last_presence_id: u64,
    leader: Option<String>,
    leader_changed: bool,
    created: Vec<u64>,
    deleted: Vec<u64>,
    dirty: Vec<u64>,
    /// Players a connection of which was sent a state update since the room started, whose
    /// clients may hold its state and so may resume.
    served: HashSet<String>,
    /// One per flush, from 1 in each run of the room, so a resume can say which update its
    /// client applied.
    update: u64,
    ticking: Option<Ticking>,
    lobby: Option<lobby::Lobby>,
}

/// What entity kinds add to a native room: its world, and what waits for its tick.
struct Ticking {
    world: World,
    /// Writes and calls in arrival order.
    actions: Vec<Action>,
    next_tick: u64,
    /// Players whose presence started or ended since the last tick.
    joined: Vec<String>,
    left: Vec<String>,
    /// Call answers, sent after the tick's state update.
    replies: Vec<(ConnectionId, Bytes)>,
    overruns: u64,
    /// The room skipped its ticks while idle, so the next one starts a new count.
    idled: bool,
    /// Milliseconds each tick took since the last stats.
    tick_ms: Vec<f64>,
    /// When the room last sent a base.
    based_at: Duration,
}

enum Action {
    Write(world::Write),
    Call {
        conn: ConnectionId,
        player: String,
        id: u64,
        name: String,
        /// None when the arguments weren't JSON.
        args: Option<serde_json::Value>,
    },
}

/// A room's tick numbers for stats, since they were last taken.
pub struct TickStats {
    pub clamps: u64,
    pub overruns: u64,
    pub tick_ms: Vec<f64>,
}

struct Conn {
    id: ConnectionId,
    player: String,
    /// Not yet sent its first state update.
    fresh: bool,
    resume_by: Option<Duration>,
    resume_from: Option<ResumeFrom>,
    speakers: Vec<String>,
    listeners: Vec<String>,
    peers_at: Option<Duration>,
    /// When the peers this connection is owed may go, held back by PEERS_INTERVAL.
    peers_due: Option<Duration>,
    /// The sequence of the last write message the connection sent.
    write_seq: u64,
    /// The sequence of the last write message the room applied, every one before it with it.
    wrote_seq: u64,
    /// `wrote_seq` as the client was last told it.
    wrote_sent: u64,
}

struct ResumeFrom {
    /// The last state update the client applied.
    update: u64,
    held: BTreeSet<u64>,
}

struct Presence {
    id: u64,
    player: String,
    name: String,
    /// JSON text, as the player wrote it.
    status: String,
    connected: bool,
    /// When `connected` turns false: the next tick after the last connection closed, so a
    /// reconnect that replaces a connection never shows.
    disconnect_at: Option<Duration>,
    remove_at: Option<Duration>,
    /// The state update that last changed it.
    changed_at: u64,
    /// Fields changed since the last state update, in the order they changed.
    changes: Vec<u64>,
}

impl Room {
    /// A native room of `schema`, woken from `base` and `log`. Without entity kinds it reads
    /// neither, as it saves nothing in them.
    #[allow(clippy::too_many_arguments)] // The fields of start-room, which a struct would only repeat.
    pub fn new(
        key: RoomKey,
        generation: Generation,
        max_speakers: Option<u32>,
        now: Duration,
        schema: Arc<Schema>,
        size: RoomSize,
        base: Bytes,
        log: &[Bytes],
    ) -> Result<Room, Malformed> {
        let ticking = if schema.kinds.is_empty() {
            None
        } else {
            let world = World::restore(schema.clone(), size, base, log, now, now + PRESENCE_GRACE)?;
            Some(Ticking {
                world,
                actions: Vec::new(),
                next_tick: 1,
                joined: Vec::new(),
                left: Vec::new(),
                replies: Vec::new(),
                overruns: 0,
                idled: false,
                tick_ms: Vec::new(),
                based_at: now,
            })
        };
        Ok(Room {
            key,
            generation,
            started: now,
            tick_rate: schema.tick_rate,
            max_speakers: max_speakers.map_or(MAX_PEERS, |n| (n as usize).min(MAX_PEERS)),
            max_connections: SizeLimits::of(size).connections,
            schema_hash: schema.hash,
            presence_kind: schema.presence_kind(),
            conns: Vec::new(),
            presence: Vec::new(),
            last_presence_id: u64::from(u32::MAX) + 1,
            leader: None,
            leader_changed: false,
            created: Vec::new(),
            deleted: Vec::new(),
            dirty: Vec::new(),
            served: HashSet::new(),
            update: 0,
            lobby: schema.lobby.clone().map(lobby::Lobby::new),
            ticking,
        })
    }

    pub fn generation(&self) -> Generation {
        self.generation
    }

    pub fn tick_rate(&self) -> u16 {
        self.tick_rate
    }

    pub fn tick(&self, now: Duration) -> u64 {
        let elapsed = now.saturating_sub(self.started);
        (elapsed.as_nanos() * u128::from(self.tick_rate) / 1_000_000_000) as u64
    }

    /// When tick `n` is due.
    fn tick_time(&self, n: u64) -> Duration {
        let nanos = u128::from(n) * 1_000_000_000 / u128::from(self.tick_rate);
        self.started + Duration::from_nanos(u64::try_from(nanos).unwrap_or(u64::MAX))
    }

    /// The earliest time `run_due` has something to do, if any.
    pub fn deadline(&self) -> Option<Duration> {
        let presence = self
            .presence
            .iter()
            .flat_map(|p| [p.disconnect_at, p.remove_at]);
        let conns = self.conns.iter().flat_map(|c| [c.resume_by, c.peers_due]);
        let tick = self
            .ticking
            .iter()
            .filter(|_| !self.idle())
            .map(|s| Some(self.tick_time(s.next_tick)));
        presence
            .chain(conns)
            .chain(tick)
            .chain([self.lobby_deadline()])
            .flatten()
            .min()
    }

    /// The room state's base: empty without entity kinds, which leave nothing to save.
    pub fn base(&self, t: Time) -> Bytes {
        match &self.ticking {
            Some(s) => s.world.base(self.tick(t.now), t.wall_ms),
            None => Bytes::new(),
        }
    }

    /// The tick numbers since they were last taken; none for a room that didn't tick since,
    /// which a room without entity kinds never does.
    pub fn take_stats(&mut self) -> Option<TickStats> {
        let s = self.ticking.as_mut()?;
        let stats = TickStats {
            clamps: s.world.take_clamps(),
            overruns: std::mem::take(&mut s.overruns),
            tick_ms: std::mem::take(&mut s.tick_ms),
        };
        let ticked = !stats.tick_ms.is_empty() || stats.clamps + stats.overruns > 0;
        ticked.then_some(stats)
    }

    /// A room with entity kinds and nothing a tick would do: no connections, nothing waiting for
    /// a tick, and no owner from a wake still to come back. It skips its ticks until that
    /// changes.
    fn idle(&self) -> bool {
        self.ticking.as_ref().is_some_and(|s| {
            self.conns.is_empty()
                && s.actions.is_empty()
                && s.joined.is_empty()
                && s.left.is_empty()
                && s.world.deadline().is_none()
        })
    }

    /// Flushes what an event changed, in a room without entity kinds; a room with them waits
    /// for its tick.
    fn changed(&mut self, t: Time, out: &mut Vec<RoomHostFrame>) {
        if self.ticking.is_none() {
            self.flush(t, out);
        }
        self.mark_idle();
    }

    /// Notes that an idle room stopped ticking, so the ticks it skips aren't
    /// counted as overruns.
    fn mark_idle(&mut self) {
        let idle = self.idle();
        if let Some(s) = &mut self.ticking {
            s.idled |= idle;
        }
    }

    pub fn open(&mut self, open: Open, t: Time, out: &mut Vec<RoomHostFrame>) {
        if open.schema_hash != self.schema_hash {
            let reason = format!(
                "hash {:016x} vs {:016x}",
                open.schema_hash, self.schema_hash
            );
            self.kick(open.connection, SCHEMA_MISMATCH, reason, out);
            return;
        }
        if self.conn(open.connection).is_some() {
            return;
        }
        if self.lobby.as_ref().is_some_and(|l| l.handing_off()) {
            let reason = "the lobby is handing off".to_owned();
            self.kick(open.connection, ROOM_FULL, reason, out);
            return;
        }
        if self.conns.len() >= self.max_connections {
            self.kick(
                open.connection,
                ROOM_FULL,
                "the room is full".to_owned(),
                out,
            );
            return;
        }
        let protocol = open.client.map_or(0, |c| c.protocol);
        if protocol < protocol::MIN_CLIENT_PROTOCOL {
            let reason = format!(
                "the client speaks protocol {protocol}; this room needs {}",
                protocol::MIN_CLIENT_PROTOCOL
            );
            self.kick(open.connection, VERSION_UNSUPPORTED, reason, out);
            return;
        }
        let player = open.player.as_str().to_owned();
        let first = !self.conns.iter().any(|c| c.player == player);
        let resumes = open.client.is_some_and(|c| c.resume == self.generation)
            && self.served.contains(&player);
        self.conns.push(Conn {
            id: open.connection,
            player: player.clone(),
            fresh: true,
            resume_by: resumes.then_some(t.now + RESUME_WAIT),
            resume_from: None,
            speakers: Vec::new(),
            listeners: Vec::new(),
            peers_at: None,
            peers_due: None,
            write_seq: 0,
            wrote_seq: 0,
            wrote_sent: 0,
        });
        self.join(&player, &open.meta);
        if self.leader.is_none() {
            self.leader = Some(player);
            self.leader_changed = true;
        }
        if first {
            self.lobby_joined(t, out);
        }
        self.changed(t, out);
    }

    /// A connection closed with `code`: 1000 when the client left, as the router passes it on.
    pub fn close(
        &mut self,
        connection: ConnectionId,
        code: u16,
        t: Time,
        out: &mut Vec<RoomHostFrame>,
    ) {
        let grace = if code == LEFT {
            Duration::ZERO
        } else {
            PRESENCE_GRACE
        };
        if let Some(player) = self.drop_conn(connection, grace, t.now) {
            self.dropped(&player, t, out);
            self.changed(t, out);
        }
    }

    /// After a connection was dropped: the lobby hears when it was its player's last.
    fn dropped(&mut self, player: &str, t: Time, out: &mut Vec<RoomHostFrame>) {
        if !self.conns.iter().any(|c| c.player == player) {
            self.lobby_left(player, t, out);
        }
    }

    /// The router's answer to a `handoff`, which only a lobby sends.
    pub fn handoff_reply(&mut self, id: u64, reply: &str, t: Time, out: &mut Vec<RoomHostFrame>) {
        self.lobby_reply(id, reply, t, out);
    }

    pub fn receive(
        &mut self,
        connection: ConnectionId,
        payload: Bytes,
        t: Time,
        out: &mut Vec<RoomHostFrame>,
    ) {
        let Some(i) = self.conn(connection) else {
            return;
        };
        if let Err(e) = self.take(i, payload, t, out) {
            self.kick(connection, KICKED, e.0.to_owned(), out);
            if let Some(player) = self.drop_conn(connection, PRESENCE_GRACE, t.now) {
                self.dropped(&player, t, out);
            }
        }
        self.changed(t, out);
    }

    /// Runs what is due at `t.now`: resumes that waited too long, presence that ended, peers
    /// held back, and the tick of a room with entity kinds.
    pub fn run_due(&mut self, t: Time, out: &mut Vec<RoomHostFrame>) {
        for c in &mut self.conns {
            if c.resume_by.is_some_and(|at| at <= t.now) {
                c.resume_by = None;
            }
        }
        let mut i = 0;
        while i < self.presence.len() {
            let p = &mut self.presence[i];
            if p.remove_at.is_some_and(|at| at <= t.now) {
                self.remove_presence(i);
                continue;
            }
            if p.disconnect_at.is_some_and(|at| at <= t.now) {
                p.disconnect_at = None;
                self.set_connected(i, false);
            }
            i += 1;
        }
        self.lobby_due(t, out);
        match &self.ticking {
            None => self.flush(t, out),
            Some(s) if t.now >= self.tick_time(s.next_tick) && !self.idle() => {
                self.run_tick(t, out)
            }
            Some(_) => self.mark_idle(),
        }
        self.announce_lobby(out);
    }

    /// One tick of a room with entity kinds: presence that started, writes and calls in arrival
    /// order, presence that ended and its `onLeave`, then the state update.
    fn run_tick(&mut self, t: Time, out: &mut Vec<RoomHostFrame>) {
        let started = crate::profile_ms();
        let tick = self.tick(t.now);
        let mut s = self
            .ticking
            .take()
            .expect("only rooms with entity kinds tick");
        if !std::mem::take(&mut s.idled) {
            s.overruns += tick.saturating_sub(s.next_tick);
        }
        s.next_tick = tick + 1;
        for player in std::mem::take(&mut s.joined) {
            s.world.join(&player, t.now);
        }
        // Every write message received so far applies in this tick, its writes queued as actions.
        for c in &mut self.conns {
            c.wrote_seq = c.write_seq;
        }
        for action in std::mem::take(&mut s.actions) {
            match action {
                Action::Write(w) => s.world.apply(w, t.now),
                Action::Call {
                    conn,
                    player,
                    id,
                    name,
                    args,
                } => {
                    let result = match args {
                        None => Err(format!("{name} takes JSON arguments")),
                        Some(args) if name == "lead" => self
                            .lead(&player, args.as_str())
                            .map(|()| "null".to_owned()),
                        Some(args) if self.lobby.is_some() && lobby::is_call(&name) => self
                            .lobby_call(&player, &name, &args, t, out)
                            .map(|()| "null".to_owned()),
                        Some(args) => {
                            let present = |p: &str| self.presence.iter().any(|q| q.player == p);
                            let caller = Caller {
                                player: &player,
                                leader: self.leader.as_deref() == Some(player.as_str()),
                                present: &present,
                            };
                            s.world.call(&caller, &name, &args, t.now)
                        }
                    };
                    let answer = match result {
                        Ok(json) => protocol::reply(id, true, json.as_bytes()),
                        Err(message) => protocol::error(id, &message),
                    };
                    s.replies.push((conn, answer));
                }
            }
        }
        let mut left = std::mem::take(&mut s.left);
        left.extend(s.world.due_absent(t.now));
        for player in left {
            s.world.leave(&player, self.leader.as_deref(), t.now);
        }
        self.ticking = Some(s);
        self.flush(t, out);
        if let Some(s) = &mut self.ticking {
            s.tick_ms.push(crate::profile_ms() - started);
        }
        self.mark_idle();
    }

    /// Answers a server API call: `message`, `state`, `state-meta` and `lead`.
    pub fn api(&mut self, request: RequestId, call: &str, t: Time, out: &mut Vec<RoomHostFrame>) {
        let (ok, result) = match serde_json::from_str::<HashMap<String, Box<RawValue>>>(call) {
            Err(_) => (false, json_string("invalid call JSON")),
            Ok(fields) => {
                let kind = fields
                    .get("type")
                    .and_then(|v| serde_json::from_str::<String>(v.get()).ok());
                match kind.as_deref() {
                    Some("message") => {
                        let message = fields.get("message").map_or("null", |v| v.get());
                        if message.len() > MAX_MESSAGE {
                            let error = format!(
                                "message is {} bytes; the limit is {MAX_MESSAGE}",
                                message.len()
                            );
                            (false, json_string(&error))
                        } else {
                            let payload = protocol::message(false, true, "", message.as_bytes());
                            self.broadcast(None, 0, payload, out);
                            (true, "null".to_owned())
                        }
                    }
                    Some("state") => (true, "{}".to_owned()),
                    Some("lead") => {
                        let player = fields
                            .get("player")
                            .and_then(|v| serde_json::from_str::<String>(v.get()).ok());
                        match player {
                            Some(p) if self.conns.iter().any(|c| c.player == p) => {
                                if self.leader.as_ref() != Some(&p) {
                                    self.leader = Some(p);
                                    self.leader_changed = true;
                                }
                                (true, "null".to_owned())
                            }
                            Some(p) => (false, json_string(&format!("{p} isn't connected"))),
                            None => (false, json_string("lead takes a player ID")),
                        }
                    }
                    Some("state-meta") => {
                        let meta = serde_json::json!({
                            "state": {},
                            "tick": self.tick(t.now),
                            "tickRate": self.tick_rate,
                            "savedAt": "1970-01-01T00:00:00.000Z",
                        });
                        (true, meta.to_string())
                    }
                    other => (
                        false,
                        json_string(&format!(
                            "unsupported call {}",
                            other.unwrap_or("undefined")
                        )),
                    ),
                }
            }
        };
        out.push(RoomHostFrame::ApiReply(ApiReply {
            room: self.key.clone(),
            generation: self.generation,
            request,
            ok,
            result,
        }));
    }

    fn take(
        &mut self,
        i: usize,
        payload: Bytes,
        t: Time,
        out: &mut Vec<RoomHostFrame>,
    ) -> Result<(), Malformed> {
        let m = protocol::decode_client(payload)?;
        let conn = &mut self.conns[i];
        // A datagram can overtake the reliable `resume`, so only a reliable message ends the wait.
        let unreliable = matches!(
            m,
            ClientMessage::Ping { .. }
                | ClientMessage::Message {
                    unreliable: true,
                    ..
                }
        );
        if conn.resume_by.is_some() && !unreliable {
            conn.resume_by = None;
            if let ClientMessage::Resume { update, ids } = m {
                self.conns[i].resume_from = Some(ResumeFrom {
                    update: update.min(self.update),
                    held: ids
                        .into_iter()
                        .filter(|&id| id >= FIRST_ENTITY_ID)
                        .collect(),
                });
                return Ok(());
            }
            // The client gets its update before anything its first message causes. In a room
            // with entity kinds, its next tick serves it.
            self.changed(t, out);
        }
        // A lobby relays nothing, so a party that never hands off isn't a relay room.
        if self.lobby.is_some() && matches!(m, ClientMessage::Message { .. }) {
            return Err(Malformed("a lobby takes no messages"));
        }
        match m {
            ClientMessage::Message {
                unreliable,
                json,
                to,
                entity: Some(entity),
                payload,
            } => {
                debug_assert!(
                    to.is_none(),
                    "decode_client refuses FLAG_ENTITY with FLAG_TO"
                );
                self.relay_to_owner(i, unreliable, json, entity, &payload, out)
            }
            ClientMessage::Message {
                unreliable,
                json,
                to,
                entity: None,
                payload,
            } => {
                self.relay_message(i, unreliable, json, to, &payload, out);
                Ok(())
            }
            ClientMessage::Ping { client_time } => {
                let payload = protocol::pong(client_time, self.tick(t.now), t.wall_ms);
                self.send(self.conns[i].id, FLAG_UNRELIABLE, payload, out);
                Ok(())
            }
            ClientMessage::Write {
                writes,
                seq,
                update,
            } => {
                // A connection yet to get its first update names one from before this run, as a
                // write held while the room slept does, so its writes go unchecked.
                let update = update.filter(|_| !self.conns[i].fresh);
                for w in writes {
                    self.write(i, w, update)?;
                }
                if let Some(seq) = seq {
                    self.conns[i].write_seq = seq;
                }
                // Without entity kinds, a write, to presence, applies at once; with them, at the tick.
                if self.ticking.is_none() {
                    self.conns[i].wrote_seq = self.conns[i].write_seq;
                }
                Ok(())
            }
            ClientMessage::Call {
                id,
                name,
                json,
                payload,
            } => {
                let Some(s) = &mut self.ticking else {
                    return self.call(i, id, &name, json, &payload, t, out);
                };
                let args = if json {
                    Some(
                        serde_json::from_slice(&payload)
                            .map_err(|_| Malformed("the call's arguments aren't JSON"))?,
                    )
                } else {
                    None
                };
                s.actions.push(Action::Call {
                    conn: self.conns[i].id,
                    player: self.conns[i].player.clone(),
                    id,
                    name,
                    args,
                });
                Ok(())
            }
            // Only a connection's first message can resume; a later one is a client out of step.
            ClientMessage::Resume { .. } => Ok(()),
        }
    }

    fn relay_message(
        &mut self,
        i: usize,
        unreliable: bool,
        json: bool,
        to: Option<Vec<String>>,
        payload: &[u8],
        out: &mut Vec<RoomHostFrame>,
    ) {
        let sender = &self.conns[i];
        let message = protocol::message(unreliable, json, &sender.player, payload);
        let flags = if unreliable { FLAG_UNRELIABLE } else { 0 };
        match to {
            None => self.broadcast(Some(sender.id), flags, message, out),
            Some(players) => {
                let recipients: Vec<ConnectionId> = self
                    .conns
                    .iter()
                    .filter(|c| c.id != sender.id && players.contains(&c.player))
                    .map(|c| c.id)
                    .collect();
                for c in recipients {
                    self.send(c, flags, message.clone(), out);
                }
            }
        }
    }

    /// Sends an entity message on to the entity's owner: to the owner's latest connection, or
    /// back to the sender when it owns the entity, with the sender and the entity. Dropped when
    /// the room owns the entity, the entity doesn't exist, or its owner has no connection that
    /// has had its first update.
    fn relay_to_owner(
        &mut self,
        i: usize,
        unreliable: bool,
        json: bool,
        entity: u64,
        payload: &[u8],
        out: &mut Vec<RoomHostFrame>,
    ) -> Result<(), Malformed> {
        let sender = &self.conns[i];
        let Some(s) = &self.ticking else {
            return Err(Malformed(
                "an entity message to a room without entity kinds",
            ));
        };
        let Some(owner) = s.world.owner_of(entity) else {
            return Ok(());
        };
        let to = if owner == sender.player {
            Some(sender.id)
        } else {
            self.conns
                .iter()
                .rev()
                .find(|c| c.player == owner && !c.fresh)
                .map(|c| c.id)
        };
        if let Some(to) = to {
            let message =
                protocol::entity_message(unreliable, json, &sender.player, entity, payload);
            let flags = if unreliable { FLAG_UNRELIABLE } else { 0 };
            self.send(to, flags, message, out);
        }
        Ok(())
    }

    fn write(
        &mut self,
        i: usize,
        w: protocol::EntityWrite,
        update: Option<u64>,
    ) -> Result<(), Malformed> {
        let player = &self.conns[i].player;
        if w.id == PRIVATE_ID {
            return protocol::decode_no_changes(w.changes);
        }
        let Some(p) = self.presence.iter().position(|p| &p.player == player) else {
            return Ok(());
        };
        // Like any room, a write to an entity the player doesn't own is dropped unread.
        if self.presence[p].id != w.id {
            if let Some(s) = &mut self.ticking
                && let Some(write) = s.world.receive(player, w.id, w.changes, update)?
            {
                s.actions.push(Action::Write(write));
            }
            return Ok(());
        }
        let Some(status) = protocol::decode_status(w.changes)? else {
            return Ok(());
        };
        if status.len() > MAX_STATUS {
            return Err(Malformed("the presence status is over 64 bytes"));
        }
        if self.presence[p].status != status {
            self.presence[p].status = status;
            self.mark(p, protocol::STATUS_FIELD);
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)] // A call's fields, and the step's time and output.
    fn call(
        &mut self,
        i: usize,
        id: u64,
        name: &str,
        json: bool,
        payload: &[u8],
        t: Time,
        out: &mut Vec<RoomHostFrame>,
    ) -> Result<(), Malformed> {
        let conn = self.conns[i].id;
        if self.lobby.is_some() && lobby::is_call(name) {
            let result = if json {
                let args = serde_json::from_slice::<serde_json::Value>(payload)
                    .map_err(|_| Malformed("the call's arguments aren't JSON"))?;
                let player = self.conns[i].player.clone();
                self.lobby_call(&player, name, &args, t, out)
            } else {
                Err(format!("{name} takes JSON arguments"))
            };
            let answer = match result {
                Ok(()) => protocol::reply(id, true, b"null"),
                Err(message) => protocol::error(id, &message),
            };
            self.send(conn, 0, answer, out);
            return Ok(());
        }
        if name != "lead" {
            let message = format!("the room has no call {}", json_string(name));
            self.send(conn, 0, protocol::error(id, &message), out);
            return Ok(());
        }
        let target = if json {
            match serde_json::from_slice::<serde_json::Value>(payload) {
                Ok(serde_json::Value::String(s)) => Some(s),
                Ok(_) => None,
                Err(_) => return Err(Malformed("the call's arguments aren't JSON")),
            }
        } else {
            None
        };
        let player = self.conns[i].player.clone();
        let answer = match self.lead(&player, target.as_deref()) {
            Err(message) => protocol::error(id, &message),
            Ok(()) => {
                self.announce_leader(out);
                protocol::reply(id, true, b"null")
            }
        };
        self.send(conn, 0, answer, out);
        Ok(())
    }

    /// `player` passes the lead to `target`, which must be connected.
    fn lead(&mut self, player: &str, target: Option<&str>) -> Result<(), String> {
        let Some(target) = target else {
            return Err("lead takes the new leader's player ID as JSON".to_owned());
        };
        if self.leader.as_deref() != Some(player) {
            return Err("only the leader can pass the lead".to_owned());
        }
        if !self.conns.iter().any(|c| c.player == target) {
            return Err(format!("{target} isn't connected"));
        }
        if self.leader.as_deref() != Some(target) {
            self.leader = Some(target.to_owned());
            self.leader_changed = true;
        }
        Ok(())
    }

    fn conn(&self, id: ConnectionId) -> Option<usize> {
        self.conns.iter().position(|c| c.id == id)
    }

    /// Forgets a connection, starting its player's `grace` when it was the player's last; a
    /// grace of zero ends their presence at the next run. Returns its player, or `None` for a
    /// connection the room didn't have.
    fn drop_conn(&mut self, id: ConnectionId, grace: Duration, now: Duration) -> Option<String> {
        let i = self.conn(id)?;
        let conn = self.conns.remove(i);
        if self.conns.iter().any(|c| c.player == conn.player) {
            return Some(conn.player);
        }
        let disconnect_at = self.tick_time(self.tick(now) + 1);
        if let Some(p) = self.presence.iter_mut().find(|p| p.player == conn.player) {
            p.remove_at = Some(now + grace);
            p.disconnect_at = Some(disconnect_at);
        }
        Some(conn.player)
    }

    /// Seats a lobby's bot: a presence entry with no connection, which entity kinds don't see.
    fn add_bot(&mut self, player: &str, name: &str) {
        self.last_presence_id -= 1;
        let id = self.last_presence_id;
        self.presence.push(Presence {
            id,
            player: player.to_owned(),
            name: name.to_owned(),
            status: "null".to_owned(),
            connected: true,
            disconnect_at: None,
            remove_at: None,
            changed_at: self.update,
            changes: Vec::new(),
        });
        self.created.push(id);
    }

    fn join(&mut self, player: &str, meta: &str) {
        if let Some(i) = self.presence.iter().position(|p| p.player == player) {
            let p = &mut self.presence[i];
            p.remove_at = None;
            p.disconnect_at = None;
            self.set_connected(i, true);
            return;
        }
        if self.presence.len() >= MAX_PRESENCE {
            let (_, oldest) = self
                .presence
                .iter()
                .enumerate()
                .filter_map(|(i, p)| p.remove_at.map(|at| (at, i)))
                .min()
                .expect("presence past the connection limit is in its grace");
            self.remove_presence(oldest);
        }
        self.last_presence_id -= 1;
        let id = self.last_presence_id;
        self.presence.push(Presence {
            id,
            player: player.to_owned(),
            name: presence_name(meta),
            status: "null".to_owned(),
            connected: true,
            disconnect_at: None,
            remove_at: None,
            changed_at: self.update,
            changes: Vec::new(),
        });
        self.created.push(id);
        if let Some(s) = &mut self.ticking {
            s.joined.push(player.to_owned());
        }
    }

    fn remove_presence(&mut self, i: usize) {
        let p = self.presence.remove(i);
        self.served.remove(&p.player);
        self.dirty.retain(|&id| id != p.id);
        if let Some(at) = self.created.iter().position(|&id| id == p.id) {
            self.created.remove(at);
        } else {
            self.deleted.push(p.id);
        }
        if self.leader.as_ref() == Some(&p.player) {
            self.leader = self.conns.first().map(|c| c.player.clone());
            self.leader_changed = true;
        }
        if let Some(s) = &mut self.ticking
            && !p.player.starts_with(BOT_PREFIX)
        {
            s.joined.retain(|j| *j != p.player);
            s.left.push(p.player);
        }
    }

    fn set_connected(&mut self, i: usize, connected: bool) {
        if self.presence[i].connected != connected {
            self.presence[i].connected = connected;
            self.mark(i, protocol::CONNECTED_FIELD);
        }
    }

    fn mark(&mut self, i: usize, field: u64) {
        let p = &mut self.presence[i];
        if !p.changes.contains(&field) {
            p.changes.push(field);
        }
        if !self.dirty.contains(&p.id) {
            self.dirty.push(p.id);
        }
    }

    /// Sends what changed since the last update to every connection, then each new connection
    /// its first update and the leader, then peers that changed. A ticking room's entity
    /// changes go to the store first, and its corrections and call answers to their players.
    fn flush(&mut self, t: Time, out: &mut Vec<RoomHostFrame>) {
        let tick = self.tick(t.now);
        self.update += 1;
        let update = self.update;
        let world = match &mut self.ticking {
            Some(s) => s.world.flush(update, tick, t.wall_ms),
            None => Flushed::default(),
        };
        // Ahead of the update, so a client knows which of its writes the corrections in it saw.
        let wrote: Vec<(ConnectionId, u64)> = self
            .conns
            .iter_mut()
            .filter(|c| c.wrote_seq != c.wrote_sent && c.resume_by.is_none())
            .map(|c| {
                c.wrote_sent = c.wrote_seq;
                (c.id, c.wrote_seq)
            })
            .collect();
        for (id, seq) in wrote {
            self.send(id, 0, protocol::wrote(seq), out);
        }
        if let Some(batch) = world.batch {
            out.push(RoomHostFrame::StoreAppend {
                room: self.key.clone(),
                generation: self.generation,
                batch,
            });
            if let Some(s) = &mut self.ticking
                && t.now >= s.based_at + BASE_INTERVAL
            {
                s.based_at = t.now;
                out.push(RoomHostFrame::StoreBase {
                    room: self.key.clone(),
                    generation: self.generation,
                    base: s.world.base(tick, t.wall_ms),
                });
            }
        }
        let mut common = world.leaves;
        for &id in &self.deleted {
            common.push(protocol::leave(id));
        }
        common.extend(world.enters);
        for p in &mut self.presence {
            if self.created.contains(&p.id) {
                p.changed_at = update;
                common.push(protocol::enter_presence(
                    self.presence_kind,
                    p.id,
                    &p.player,
                    &p.name,
                    &p.status,
                    p.connected,
                ));
            }
        }
        common.extend(world.changes);
        for &id in &self.dirty {
            if self.created.contains(&id) {
                continue;
            }
            let Some(p) = self.presence.iter_mut().find(|p| p.id == id) else {
                continue;
            };
            p.changed_at = update;
            let changes: Vec<PresenceChange<'_>> = p
                .changes
                .iter()
                .map(|&f| match f {
                    protocol::NAME_FIELD => PresenceChange::Name(&p.name),
                    protocol::STATUS_FIELD => PresenceChange::Status(&p.status),
                    _ => PresenceChange::Connected(p.connected),
                })
                .collect();
            common.push(protocol::change_presence(id, &changes));
        }
        // After the changes, so a client applies a tick's changes before it takes ownership.
        common.extend(world.owners);
        self.created.clear();
        self.deleted.clear();
        self.dirty.clear();
        for p in &mut self.presence {
            p.changes.clear();
        }
        if !world.released.is_empty() || !world.corrections.is_empty() {
            let mut own: HashMap<ConnectionId, Vec<Bytes>> = HashMap::new();
            for (player, op) in world.released.iter().chain(&world.corrections) {
                for c in self
                    .conns
                    .iter()
                    .filter(|c| c.player == *player && !c.fresh)
                {
                    own.entry(c.id).or_default().push(op.clone());
                }
            }
            for (id, ops) in own {
                let mut parts = protocol::pack_parts(update, tick, self.generation.0, 0, &ops);
                // The broadcast that follows ends this connection's update for the tick.
                if !common.is_empty()
                    && let Some(last) = parts.last_mut()
                {
                    last[0] &= !PART_END;
                }
                for part in parts {
                    let part = protocol::deflated(part);
                    self.send(id, 0, protocol::state(&part), out);
                }
            }
        }
        if !common.is_empty() {
            for part in protocol::pack_parts(update, tick, self.generation.0, 0, &common) {
                let part = protocol::deflated(part);
                self.broadcast(None, 0, protocol::state(&part), out);
            }
        }
        self.announce_leader(out);
        self.announce_lobby(out);
        for i in 0..self.conns.len() {
            if self.conns[i].fresh && self.conns[i].resume_by.is_none() {
                self.serve(i, tick, out);
            }
        }
        if let Some(s) = &mut self.ticking {
            for (id, answer) in std::mem::take(&mut s.replies) {
                out.push(RoomHostFrame::Send(Unicast {
                    room: self.key.clone(),
                    generation: self.generation,
                    connection: id,
                    flags: 0,
                    payload: answer,
                }));
            }
        }
        self.send_peers(t.now, out);
    }

    /// A new connection's first update: everything, or after a resume what the client doesn't
    /// hold or that changed, as in the TypeScript runtime.
    fn serve(&mut self, i: usize, tick: u64, out: &mut Vec<RoomHostFrame>) {
        let conn = &mut self.conns[i];
        let mut ops = vec![
            protocol::enter_empty(SHARED_KIND, SHARED_ID, ""),
            protocol::enter_empty(PRIVATE_KIND, PRIVATE_ID, &conn.player),
        ];
        let resume = conn.resume_from.take();
        if let Some(s) = &mut self.ticking {
            let from = resume.as_ref().map(|r| (r.update, &r.held));
            ops.extend(s.world.first_update(&conn.player, from));
        }
        for p in &self.presence {
            let send = resume.as_ref().is_none_or(|from| {
                !from.held.contains(&p.id) || p.changed_at > from.update || p.player == conn.player
            });
            if send {
                ops.push(protocol::enter_presence(
                    self.presence_kind,
                    p.id,
                    &p.player,
                    &p.name,
                    &p.status,
                    p.connected,
                ));
            }
        }
        if let Some(from) = &resume {
            for &id in &from.held {
                let entity = self.ticking.as_ref().is_some_and(|s| s.world.contains(id));
                if !entity && !self.presence.iter().any(|p| p.id == id) {
                    ops.push(protocol::leave(id));
                }
            }
        }
        let flags = if resume.is_some() {
            PART_RESUME
        } else {
            PART_RESET
        };
        conn.fresh = false;
        let (id, player) = (conn.id, conn.player.clone());
        let update = self.update;
        for part in protocol::pack_parts(update, tick, self.generation.0, flags, &ops) {
            let part = protocol::deflated(part);
            self.send(id, 0, protocol::state(&part), out);
        }
        let leader = protocol::leader(self.leader.as_deref().unwrap_or(""));
        self.send(id, 0, leader, out);
        if self.lobby.is_some() {
            let lobby = protocol::lobby(&self.lobby_json());
            self.send(id, 0, lobby, out);
        }
        self.served.insert(player);
    }

    /// Tells every connection that has had its first update of a new leader. The others hear
    /// of it with their first update.
    fn announce_leader(&mut self, out: &mut Vec<RoomHostFrame>) {
        if !std::mem::take(&mut self.leader_changed) {
            return;
        }
        let payload = protocol::leader(self.leader.as_deref().unwrap_or(""));
        if self.conns.iter().all(|c| !c.fresh) {
            if !self.conns.is_empty() {
                self.broadcast(None, 0, payload, out);
            }
            return;
        }
        let told: Vec<ConnectionId> = self
            .conns
            .iter()
            .filter(|c| !c.fresh)
            .map(|c| c.id)
            .collect();
        for id in told {
            self.send(id, 0, payload.clone(), out);
        }
    }

    /// Everyone connected hears everyone else, earliest connected first, up to max speakers.
    fn send_peers(&mut self, now: Duration, out: &mut Vec<RoomHostFrame>) {
        let mut players: Vec<String> = Vec::with_capacity(self.conns.len());
        for c in &self.conns {
            if !players.contains(&c.player) {
                players.push(c.player.clone());
            }
        }
        let speakers: HashMap<&str, Vec<String>> = players
            .iter()
            .map(|listener| {
                let mut list: Vec<String> = players
                    .iter()
                    .filter(|&p| p != listener)
                    .take(self.max_speakers)
                    .cloned()
                    .collect();
                list.sort();
                (listener.as_str(), list)
            })
            .collect();
        let mut sends = Vec::new();
        for c in &mut self.conns {
            let heard = &speakers[c.player.as_str()];
            let mut listeners: Vec<String> = players
                .iter()
                .filter(|&q| speakers[q.as_str()].contains(&c.player))
                .cloned()
                .collect();
            listeners.sort();
            if *heard == c.speakers && listeners == c.listeners {
                c.peers_due = None;
                continue;
            }
            if let Some(at) = c.peers_at.map(|at| at + PEERS_INTERVAL)
                && now < at
            {
                c.peers_due = Some(at);
                continue;
            }
            c.speakers = heard.clone();
            c.listeners = listeners;
            c.peers_at = Some(now);
            c.peers_due = None;
            sends.push((c.id, protocol::peers(&c.speakers, &c.listeners)));
        }
        for (id, payload) in sends {
            self.send(id, 0, payload, out);
        }
    }

    fn send(
        &self,
        connection: ConnectionId,
        flags: u8,
        payload: Bytes,
        out: &mut Vec<RoomHostFrame>,
    ) {
        out.push(RoomHostFrame::Send(Unicast {
            room: self.key.clone(),
            generation: self.generation,
            connection,
            flags,
            payload,
        }));
    }

    fn broadcast(
        &self,
        except: Option<ConnectionId>,
        flags: u8,
        payload: Bytes,
        out: &mut Vec<RoomHostFrame>,
    ) {
        out.push(RoomHostFrame::Broadcast(Broadcast {
            room: self.key.clone(),
            generation: self.generation,
            except,
            flags,
            payload,
        }));
    }

    fn kick(
        &self,
        connection: ConnectionId,
        code: u16,
        reason: String,
        out: &mut Vec<RoomHostFrame>,
    ) {
        out.push(RoomHostFrame::Kick(Kick {
            room: self.key.clone(),
            generation: self.generation,
            connection,
            code,
            reason,
        }));
    }
}

/// The token meta's `name`, when it's a string of at most 64 UTF-16 units, as JavaScript
/// counts a string's length.
fn presence_name(meta: &str) -> String {
    let Ok(serde_json::Value::Object(meta)) = serde_json::from_str(meta) else {
        return String::new();
    };
    match meta.get("name") {
        Some(serde_json::Value::String(name))
            if name.encode_utf16().count() <= MAX_PRESENCE_NAME =>
        {
            name.clone()
        }
        _ => String::new(),
    }
}

fn json_string(s: &str) -> String {
    serde_json::Value::from(s).to_string()
}

#[cfg(test)]
mod tests {
    use irt_room_link::{ClientHello, PlayerId};
    use serde_json::Value;

    use super::*;
    use crate::protocol::EMPTY_SCHEMA_HASH;

    /// The close code of a dropped connection, as the router passes it on.
    const DROPPED: u16 = 1006;

    fn key() -> RoomKey {
        RoomKey {
            project: "demo".parse().expect("valid slug"),
            room: "r1".parse().expect("valid room ID"),
        }
    }

    fn at(ms: u64) -> Time {
        Time {
            now: Duration::from_millis(ms),
            wall_ms: 1_700_000_000_000.0 + ms as f64,
        }
    }

    fn open(connection: u64, player: &str, name: &str, resume: u64) -> Open {
        Open {
            room: key(),
            generation: Generation(7),
            connection: ConnectionId(connection),
            player: PlayerId::try_from(player).expect("valid player ID"),
            meta: serde_json::json!({ "name": name }).to_string(),
            schema_hash: EMPTY_SCHEMA_HASH,
            client: Some(ClientHello {
                protocol: protocol::CLIENT_PROTOCOL,
                resume: Generation(resume),
            }),
            slept: false,
            connected_ms: None,
            network: None,
            v10: false,
            handoff: None,
        }
    }

    #[test]
    fn a_player_who_leaves_ends_their_presence_at_once_and_one_who_drops_keeps_the_grace() {
        let mut room = schemaless(Generation(7), None, Duration::ZERO);
        let mut out = Vec::new();
        room.open(open(1, "alice", "Alice", 0), at(0), &mut out);
        room.open(open(2, "bob", "Bob", 0), at(0), &mut out);
        room.close(ConnectionId(1), LEFT, at(10), &mut out);
        room.close(ConnectionId(2), DROPPED, at(10), &mut out);
        assert_eq!(room.deadline(), Some(Duration::from_millis(10)));
        room.run_due(at(10), &mut out);
        let players = |room: &Room| -> Vec<String> {
            room.presence.iter().map(|p| p.player.clone()).collect()
        };
        assert_eq!(players(&room), ["bob"]);
        room.run_due(at(10_009), &mut out);
        assert_eq!(players(&room), ["bob"]);
        room.run_due(at(10_010), &mut out);
        assert!(players(&room).is_empty());
    }

    #[test]
    fn a_resume_that_never_comes_gets_a_full_update_after_the_wait() {
        let mut room = schemaless(Generation(7), None, Duration::ZERO);
        let mut out = Vec::new();
        room.open(open(1, "alice", "Alice", 0), at(0), &mut out);
        room.close(ConnectionId(1), DROPPED, at(10), &mut out);
        out.clear();
        room.open(open(2, "alice", "Alice", 7), at(20), &mut out);
        assert!(out.is_empty());
        assert_eq!(room.deadline(), Some(Duration::from_millis(2020)));
        room.run_due(at(2020), &mut out);
        let RoomHostFrame::Send(first) = &out[0] else {
            panic!("expected the full update, got {:?}", out[0]);
        };
        assert_eq!(first.payload[1] & PART_RESET, PART_RESET);
    }

    #[test]
    fn a_player_whose_presence_ended_gets_a_full_update_rather_than_a_resume() {
        let mut room = schemaless(Generation(7), None, Duration::ZERO);
        let mut out = Vec::new();
        room.open(open(1, "alice", "Alice", 0), at(0), &mut out);
        room.close(ConnectionId(1), DROPPED, at(10), &mut out);
        room.run_due(at(10_010), &mut out);
        out.clear();
        room.open(open(2, "alice", "Alice", 7), at(10_020), &mut out);
        let first = out
            .iter()
            .find_map(|f| match f {
                RoomHostFrame::Send(s) => Some(s),
                _ => None,
            })
            .expect("a full update without waiting for a resume");
        assert_eq!(first.payload[1] & PART_RESET, PART_RESET);
    }

    #[test]
    fn listeners_hear_at_most_max_speakers_earliest_first() {
        let mut room = schemaless(Generation(7), Some(2), Duration::ZERO);
        let mut out = Vec::new();
        for (i, p) in ["d", "c", "b", "a"].iter().enumerate() {
            room.open(open(i as u64 + 1, p, p, 0), at(0), &mut out);
        }
        room.run_due(at(1000), &mut out);
        let peers: HashMap<u64, Bytes> = out
            .iter()
            .filter_map(|f| match f {
                RoomHostFrame::Send(s) if s.payload[0] == 9 => {
                    Some((s.connection.0, s.payload.clone()))
                }
                _ => None,
            })
            .collect();
        let strings = |v: &[&str]| v.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        assert_eq!(
            peers[&4],
            protocol::peers(&strings(&["c", "d"]), &strings(&[]))
        );
        assert_eq!(
            peers[&1],
            protocol::peers(&strings(&["b", "c"]), &strings(&["a", "b", "c"]))
        );
    }

    #[test]
    fn presence_names_longer_than_64_utf16_units_are_dropped() {
        assert_eq!(presence_name(r#"{"name":"Ann"}"#), "Ann");
        assert_eq!(
            presence_name(&serde_json::json!({ "name": "é".repeat(64) }).to_string()),
            "é".repeat(64)
        );
        assert_eq!(
            presence_name(&serde_json::json!({ "name": "😀".repeat(33) }).to_string()),
            ""
        );
        assert_eq!(presence_name("null"), "");
    }

    #[test]
    fn ticks_follow_elapsed_time() {
        let room = schemaless(Generation(1), None, Duration::from_secs(5));
        assert_eq!(room.tick(Duration::from_secs(5)), 0);
        assert_eq!(room.tick(Duration::from_millis(5049)), 0);
        assert_eq!(room.tick(Duration::from_millis(6000)), 20);
    }

    const ENTITY_VECTORS: &str = include_str!("../../../tests/vectors/native-entities.json");

    fn schemaless(generation: Generation, max_speakers: Option<u32>, now: Duration) -> Room {
        let schema = Arc::new(Schema::empty());
        Room::new(
            key(),
            generation,
            max_speakers,
            now,
            schema,
            RoomSize::Standard,
            Bytes::new(),
            &[],
        )
        .expect("no room state to read")
    }

    /// The vectors' type with entity kinds: `thing` spawned by anyone with a speed limit,
    /// `item` with `free` ownership.
    fn entity_schema() -> Arc<Schema> {
        let v: Value = serde_json::from_str(ENTITY_VECTORS).expect("valid vectors");
        let types = crate::schema::Types::parse(v["manifest"].to_string().as_bytes())
            .expect("valid manifest");
        types.get("default").expect("a native type")
    }

    fn entity_room(base: Bytes) -> Room {
        Room::new(
            key(),
            Generation(7),
            None,
            Duration::ZERO,
            entity_schema(),
            RoomSize::Small,
            base,
            &[],
        )
        .expect("valid room state")
    }

    fn entity_open(connection: u64, player: &str) -> Open {
        Open {
            schema_hash: entity_schema().hash,
            ..open(connection, player, player, 0)
        }
    }

    fn call_message(id: u64, name: &str, args: &str) -> Bytes {
        irt_room_link::encode_with(|w| {
            w.u8(7)
                .varint(id)
                .string(name)
                .u8(protocol::FLAG_JSON)
                .raw(args.as_bytes());
        })
    }

    fn write_message(id: u64, changes: &[u8]) -> Bytes {
        irt_room_link::encode_with(|w| {
            w.u8(6).varint(1).varint(id).bytes(changes);
        })
    }

    /// Where the first frame matching `want` is among `out`.
    fn position(out: &[RoomHostFrame], want: impl Fn(&RoomHostFrame) -> bool) -> usize {
        out.iter().position(want).expect("a matching frame")
    }

    fn state_to(f: &RoomHostFrame, connection: u64) -> Option<&Bytes> {
        match f {
            RoomHostFrame::Send(s) if s.connection.0 == connection && s.payload[0] == 4 => {
                Some(&s.payload)
            }
            _ => None,
        }
    }

    #[test]
    fn a_room_with_entity_kinds_waits_for_its_tick_and_answers_calls_after_the_update() {
        let mut room = entity_room(Bytes::new());
        assert_eq!(room.tick_rate(), 20);
        let mut out = Vec::new();
        room.open(entity_open(1, "alice"), at(0), &mut out);
        room.receive(
            ConnectionId(1),
            call_message(1, "spawn", r#"{"kind":"thing"}"#),
            at(10),
            &mut out,
        );
        assert!(out.is_empty());
        assert_eq!(room.deadline(), Some(Duration::from_millis(50)));
        room.run_due(at(50), &mut out);
        let appended = position(&out, |f| matches!(f, RoomHostFrame::StoreAppend { .. }));
        let first = position(&out, |f| state_to(f, 1).is_some());
        let reply = position(
            &out,
            |f| matches!(f, RoomHostFrame::Send(s) if s.payload[0] == 10),
        );
        assert!(appended < first && first < reply);
        let RoomHostFrame::Send(r) = &out[reply] else {
            unreachable!()
        };
        assert_eq!(r.payload, protocol::reply(1, true, b"2"));
        assert_eq!(room.deadline(), Some(Duration::from_millis(100)));
    }

    #[test]
    fn a_correction_goes_to_its_owner_before_the_tick_broadcast() {
        let mut room = entity_room(Bytes::new());
        let mut out = Vec::new();
        room.open(entity_open(1, "alice"), at(0), &mut out);
        room.open(entity_open(2, "bob"), at(0), &mut out);
        room.receive(
            ConnectionId(1),
            call_message(1, "spawn", r#"{"kind":"thing"}"#),
            at(0),
            &mut out,
        );
        room.run_due(at(50), &mut out);
        out.clear();
        // `alive` isn't writable, so the write is refused and alice is corrected.
        let refused = irt_room_link::encode_with(|w| {
            w.varint(2).varint(0).u32(5.0f32.to_bits()).varint(4).u8(0);
        });
        room.receive(
            ConnectionId(1),
            write_message(2, &refused),
            at(60),
            &mut out,
        );
        room.receive(
            ConnectionId(2),
            call_message(1, "spawn", r#"{"kind":"item"}"#),
            at(60),
            &mut out,
        );
        room.run_due(at(100), &mut out);
        let own = position(&out, |f| state_to(f, 1).is_some());
        let common = position(
            &out,
            |f| matches!(f, RoomHostFrame::Broadcast(b) if b.payload[0] == 4),
        );
        assert!(own < common);
        let part = &state_to(&out[own], 1).expect("a state update")[1..];
        assert_eq!(part[0] & PART_END, 0);
        assert!(part.ends_with(&[5, 2, 6, 1, 0, 0, 0, 0, 0]));
        assert!(!out.iter().any(|f| state_to(f, 2).is_some()));
    }

    #[test]
    fn tells_a_writer_which_write_message_it_applied_before_the_update_with_its_correction() {
        let mut room = entity_room(Bytes::new());
        let mut out = Vec::new();
        room.open(entity_open(1, "alice"), at(0), &mut out);
        room.receive(
            ConnectionId(1),
            call_message(1, "spawn", r#"{"kind":"thing"}"#),
            at(0),
            &mut out,
        );
        room.run_due(at(50), &mut out);
        out.clear();
        let refused = irt_room_link::encode_with(|w| {
            w.varint(2).varint(0).u32(5.0f32.to_bits()).varint(4).u8(0);
        });
        let numbered = irt_room_link::encode_with(|w| {
            w.u8(6).varint(1).varint(2).bytes(&refused).varint(3);
        });
        room.receive(ConnectionId(1), numbered, at(60), &mut out);
        room.run_due(at(100), &mut out);
        let wrote = position(
            &out,
            |f| matches!(f, RoomHostFrame::Send(s) if s.connection.0 == 1 && s.payload[..] == [17, 3]),
        );
        assert!(wrote < position(&out, |f| state_to(f, 1).is_some()));
        // Told once: a tick with no new write message says nothing.
        out.clear();
        room.run_due(at(150), &mut out);
        assert!(
            !out.iter()
                .any(|f| matches!(f, RoomHostFrame::Send(s) if s.payload[0] == 17))
        );
    }

    fn entity_message(entity: u64, payload: &[u8]) -> Bytes {
        irt_room_link::encode_with(|w| {
            w.u8(2)
                .u8(protocol::FLAG_JSON | protocol::FLAG_ENTITY)
                .varint(entity)
                .raw(payload);
        })
    }

    /// The messages among `out`, by connection.
    fn messages(out: &[RoomHostFrame]) -> Vec<(u64, Bytes)> {
        out.iter()
            .filter_map(|f| match f {
                RoomHostFrame::Send(s) if s.payload[0] == 2 => {
                    Some((s.connection.0, s.payload.clone()))
                }
                _ => None,
            })
            .collect()
    }

    #[test]
    fn an_entity_message_goes_to_the_entity_owner_and_nowhere_else() {
        let mut room = entity_room(Bytes::new());
        let mut out = Vec::new();
        room.open(entity_open(1, "alice"), at(0), &mut out);
        room.open(entity_open(2, "bob"), at(0), &mut out);
        room.receive(
            ConnectionId(1),
            call_message(1, "spawn", r#"{"kind":"thing"}"#),
            at(10),
            &mut out,
        );
        room.run_due(at(50), &mut out);
        out.clear();
        let hit = |from: u64, room: &mut Room, out: &mut Vec<RoomHostFrame>| {
            out.clear();
            room.receive(ConnectionId(from), entity_message(2, b"{}"), at(60), out);
            messages(out)
        };
        assert_eq!(
            hit(2, &mut room, &mut out),
            vec![(1, protocol::entity_message(false, true, "bob", 2, b"{}"))]
        );
        assert_eq!(
            hit(1, &mut room, &mut out),
            vec![(1, protocol::entity_message(false, true, "alice", 2, b"{}"))],
            "back to a sender who owns it"
        );
        out.clear();
        room.receive(ConnectionId(2), entity_message(99, b"{}"), at(60), &mut out);
        assert!(messages(&out).is_empty(), "no such entity");

        // An entity the room owns goes to nobody.
        room.receive(
            ConnectionId(1),
            call_message(2, "release", "2"),
            at(110),
            &mut out,
        );
        room.run_due(at(150), &mut out);
        assert!(hit(2, &mut room, &mut out).is_empty());
    }

    #[test]
    fn a_write_from_a_connection_yet_to_get_its_first_update_goes_unchecked() {
        let mut room = entity_room(Bytes::new());
        let mut out = Vec::new();
        room.open(entity_open(1, "alice"), at(0), &mut out);
        room.receive(
            ConnectionId(1),
            call_message(1, "spawn", r#"{"kind":"thing"}"#),
            at(0),
            &mut out,
        );
        room.run_due(at(50), &mut out);
        // Alice connects again, naming update 0, from before the enter: stale on a connection
        // that has had its first update, unchecked on one that hasn't, as a write held while the
        // room slept is.
        room.open(entity_open(2, "alice"), at(60), &mut out);
        let write = |x: f32| {
            let changes = irt_room_link::encode_with(|w| {
                w.varint(1).varint(0).u32(x.to_bits());
            });
            irt_room_link::encode_with(|w| {
                w.u8(6)
                    .varint(1)
                    .varint(2)
                    .bytes(&changes)
                    .varint(1)
                    .varint(0);
            })
        };
        let changed = |out: &[RoomHostFrame]| {
            out.iter()
                .any(|f| matches!(f, RoomHostFrame::StoreAppend { .. }))
        };
        out.clear();
        room.receive(ConnectionId(2), write(7.0), at(60), &mut out);
        room.run_due(at(100), &mut out);
        assert!(changed(&out), "unchecked before its first update");
        out.clear();
        room.receive(ConnectionId(2), write(8.0), at(110), &mut out);
        room.run_due(at(150), &mut out);
        assert!(!changed(&out), "stale after it");
    }

    #[test]
    fn a_small_room_kicks_its_33rd_connection_and_a_wrong_schema() {
        let mut room = entity_room(Bytes::new());
        let mut out = Vec::new();
        for i in 0..32 {
            room.open(entity_open(i + 1, &format!("p{i}")), at(0), &mut out);
        }
        assert!(out.is_empty());
        room.open(entity_open(33, "late"), at(0), &mut out);
        room.open(open(34, "old", "Old", 0), at(0), &mut out);
        let kicks: Vec<(u64, u16)> = out
            .iter()
            .filter_map(|f| match f {
                RoomHostFrame::Kick(k) => Some((k.connection.0, k.code)),
                _ => None,
            })
            .collect();
        assert_eq!(kicks, vec![(33, ROOM_FULL), (34, SCHEMA_MISMATCH)]);
    }

    #[test]
    fn a_woken_room_sends_its_entities_with_their_owners() {
        let mut room = entity_room(Bytes::new());
        let mut out = Vec::new();
        room.open(entity_open(1, "alice"), at(0), &mut out);
        room.receive(
            ConnectionId(1),
            call_message(1, "spawn", r#"{"kind":"item","values":{"x":2}}"#),
            at(0),
            &mut out,
        );
        room.run_due(at(50), &mut out);
        let base = room.base(at(60));
        let schema = entity_schema();
        let item = &schema.kinds[1];
        let values = [crate::schema::Value::F32(2.0), crate::schema::Value::Int(1)];
        let enter = protocol::enter(3, item, 2, "alice", &values);

        let mut woken = entity_room(base);
        out.clear();
        woken.open(entity_open(1, "bob"), at(0), &mut out);
        woken.run_due(at(50), &mut out);
        let first = out
            .iter()
            .find_map(|f| state_to(f, 1))
            .expect("bob's first update");
        let ops = &first[1..];
        assert!(ops.windows(enter.len()).any(|w| w == &enter[..]));
    }

    #[test]
    fn an_idle_room_skips_its_ticks_and_counts_no_overruns_after() {
        let mut room = entity_room(Bytes::new());
        assert_eq!(room.deadline(), None);
        let mut out = Vec::new();
        room.open(entity_open(1, "alice"), at(0), &mut out);
        room.run_due(at(50), &mut out);
        room.close(ConnectionId(1), DROPPED, at(60), &mut out);
        // Ticks run until the presence ends and its onLeave has run.
        while let Some(at_) = room.deadline() {
            room.run_due(
                Time {
                    now: at_,
                    wall_ms: 0.0,
                },
                &mut out,
            );
        }
        assert!(room.presence.is_empty());
        let ticked = room.take_stats().expect("ticks ran");
        assert_eq!(room.take_stats().map(|s| s.tick_ms.len()), None);
        out.clear();
        room.open(entity_open(2, "bob"), at(60_000), &mut out);
        assert_eq!(
            room.deadline(),
            Some(room.tick_time(room.ticking.as_ref().map_or(0, |s| s.next_tick)))
        );
        room.run_due(at(60_000), &mut out);
        let stats = room.take_stats().expect("a tick ran");
        assert_eq!((stats.overruns, ticked.overruns), (0, 0));
        assert!(out.iter().any(|f| state_to(f, 2).is_some()));
    }
}
