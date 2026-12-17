use std::time::Duration;

use irt_room_link::{BOT_PREFIX, RoomHostFrame};
use serde_json::{Value, json};

use super::{Room, Time};
use crate::protocol;
use crate::schema::{self, Start, UpTo};

/// How long a lobby waits for the router's `handoff-reply` before it counts as `unavailable`.
pub const HANDOFF_DEADLINE: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Copy, PartialEq)]
enum Phase {
    Waiting,
    Countdown { ends: Duration, starts_at_ms: f64 },
    HandingOff { id: u64, deadline: Duration },
}

/// A native room's lobby: its phase, who is ready and its bots. It saves nothing, so a lobby
/// that wakes is waiting with no bots.
pub struct Lobby {
    settings: schema::Lobby,
    phase: Phase,
    /// People who called `ready` with true, since the last handoff.
    ready: Vec<String>,
    failed: Option<&'static str>,
    /// People the router refused to move this round, having moved them too often; the
    /// handoff goes again without them.
    left_out: Vec<String>,
    /// The people the handoff in flight asked to move.
    sent: Vec<String>,
    /// Bot player IDs, in the order they were added.
    bots: Vec<String>,
    last_bot: u64,
    /// When bots may be added: `bots.wait` after the first person joined.
    bots_at: Option<Duration>,
    last_handoff: u64,
    /// The `lobby` message changed since connections were last told.
    changed: bool,
}

impl Lobby {
    pub fn new(settings: schema::Lobby) -> Lobby {
        Lobby {
            settings,
            phase: Phase::Waiting,
            ready: Vec::new(),
            failed: None,
            left_out: Vec::new(),
            sent: Vec::new(),
            bots: Vec::new(),
            last_bot: 0,
            bots_at: None,
            last_handoff: 0,
            changed: true,
        }
    }

    pub fn handing_off(&self) -> bool {
        matches!(self.phase, Phase::HandingOff { .. })
    }

    pub fn deadline(&self, people: usize) -> Option<Duration> {
        let phase = match self.phase {
            Phase::Waiting => None,
            Phase::Countdown { ends, .. } => Some(ends),
            Phase::HandingOff { deadline, .. } => Some(deadline),
        };
        let bots = self
            .bots_at
            .filter(|_| self.bots.len() < self.wanted_bots(people, None));
        phase.into_iter().chain(bots).min()
    }

    /// Bots the lobby should have: none before `bots.wait` has passed or without people, else
    /// enough to fill to `upTo`, never past `maxPlayers`. `now` is `None` to ask as if the
    /// wait were over.
    fn wanted_bots(&self, people: usize, now: Option<Duration>) -> usize {
        let Some(bots) = &self.settings.bots else {
            return 0;
        };
        let waited = match (self.bots_at, now) {
            (None, _) => false,
            (Some(_), None) => true,
            (Some(at), Some(now)) => now >= at,
        };
        if people == 0 || !waited {
            return 0;
        }
        let target = match bots.up_to {
            UpTo::Min => self.settings.min_players,
            UpTo::Max => self.settings.max_players,
        };
        target.saturating_sub(people)
    }

    fn json(&self, people_ready: impl Iterator<Item = String>) -> String {
        let ready: Vec<String> = people_ready.chain(self.bots.iter().cloned()).collect();
        let (phase, starts_at) = match self.phase {
            Phase::Waiting => ("waiting", None),
            Phase::Countdown { starts_at_ms, .. } => ("countdown", Some(starts_at_ms as u64)),
            Phase::HandingOff { .. } => ("handing-off", None),
        };
        json!({
            "phase": phase,
            "ready": ready,
            "startsAt": starts_at,
            "min": self.settings.min_players,
            "max": self.settings.max_players,
            "failed": self.failed,
        })
        .to_string()
    }
}

/// Whether a call is one a lobby answers.
pub fn is_call(name: &str) -> bool {
    matches!(name, "ready" | "start" | "cancel")
}

/// What the router answered, as a lobby shows it in `failed`.
fn failure(reply: &Value) -> Option<&'static str> {
    if reply["room"].is_string() {
        return None;
    }
    Some(match reply["error"].as_str() {
        Some("players") => "players",
        Some("limit") => "limit",
        Some("spending") => "spending",
        _ => "unavailable",
    })
}

impl Room {
    /// Distinct players with a connection, in the order they joined.
    fn people(&self) -> Vec<String> {
        self.presence
            .iter()
            .filter(|p| self.conns.iter().any(|c| c.player == p.player))
            .map(|p| p.player.clone())
            .collect()
    }

    pub(super) fn lobby_deadline(&self) -> Option<Duration> {
        let lobby = self.lobby.as_ref()?;
        lobby.deadline(self.people().len())
    }

    /// A person's first connection opened. `t.now` starts the bots' wait for the lobby's first.
    pub(super) fn lobby_joined(&mut self, t: Time, out: &mut Vec<RoomHostFrame>) {
        let people = self.people().len();
        let Some(lobby) = &mut self.lobby else {
            return;
        };
        if lobby.bots_at.is_none()
            && let Some(bots) = &lobby.settings.bots
        {
            lobby.bots_at = Some(t.now + bots.wait);
        }
        self.seat_bots(t.now);
        self.lobby_changed();
        let full = self.lobby.as_ref().is_some_and(|l| {
            l.settings.start == Start::Full && people + l.bots.len() >= l.settings.max_players
        });
        if full {
            self.try_countdown(t, out);
        } else {
            self.check_lobby(t, out);
        }
    }

    /// A person's last connection closed: they're no longer ready, and with no one left the
    /// bots leave too.
    pub(super) fn lobby_left(&mut self, player: &str, t: Time, out: &mut Vec<RoomHostFrame>) {
        let people = self.people().len();
        let Some(lobby) = &mut self.lobby else {
            return;
        };
        lobby.ready.retain(|p| p != player);
        if people == 0 {
            lobby.bots_at = None;
        }
        self.seat_bots(t.now);
        self.lobby_changed();
        self.check_lobby(t, out);
    }

    /// Adds or removes bots to keep the lobby at what its settings want; the bot added last
    /// leaves first. A lobby handing off keeps the bots it listed.
    fn seat_bots(&mut self, now: Duration) {
        let people = self.people().len();
        let Some(lobby) = &self.lobby else {
            return;
        };
        if lobby.handing_off() {
            return;
        }
        let wanted = lobby
            .wanted_bots(people, Some(now))
            .min(lobby.settings.max_players.saturating_sub(people));
        let mut have = lobby.bots.len();
        while have > wanted {
            let Some(bot) = self.lobby.as_mut().and_then(|l| l.bots.pop()) else {
                break;
            };
            if let Some(i) = self.presence.iter().position(|p| p.player == bot) {
                self.remove_presence(i);
            }
            have -= 1;
            self.lobby_changed();
        }
        while have < wanted {
            let Some(lobby) = &mut self.lobby else {
                break;
            };
            lobby.last_bot += 1;
            let n = lobby.last_bot;
            let bot = format!("{BOT_PREFIX}{n}");
            lobby.bots.push(bot.clone());
            self.add_bot(&bot, &format!("Bot {n}"));
            have += 1;
            self.lobby_changed();
        }
    }

    fn lobby_changed(&mut self) {
        if let Some(lobby) = &mut self.lobby {
            lobby.changed = true;
        }
    }

    /// Whether the countdown's rule holds: `allReady` with every person ready. `leader` waits
    /// for `start`, and `full` for the join that fills the lobby.
    fn check_lobby(&mut self, t: Time, out: &mut Vec<RoomHostFrame>) {
        let people = self.people();
        let Some(lobby) = &mut self.lobby else {
            return;
        };
        let seated = people.len() + lobby.bots.len();
        match lobby.phase {
            Phase::Countdown { .. } if seated < lobby.settings.min_players => {
                lobby.phase = Phase::Waiting;
                lobby.changed = true;
            }
            Phase::Waiting
                if lobby.settings.start == Start::AllReady
                    && !people.is_empty()
                    && people.iter().all(|p| lobby.ready.contains(p)) =>
            {
                self.try_countdown(t, out);
            }
            _ => {}
        }
    }

    /// Starts the countdown from waiting, with at least `minPlayers` people and bots. A
    /// countdown of 0 hands off at once.
    fn try_countdown(&mut self, t: Time, out: &mut Vec<RoomHostFrame>) -> bool {
        let people = self.people().len();
        let Some(lobby) = &mut self.lobby else {
            return false;
        };
        if lobby.phase != Phase::Waiting || people + lobby.bots.len() < lobby.settings.min_players {
            return false;
        }
        let countdown = lobby.settings.countdown;
        lobby.failed = None;
        lobby.left_out.clear();
        lobby.changed = true;
        lobby.phase = Phase::Countdown {
            ends: t.now + countdown,
            starts_at_ms: t.wall_ms + countdown.as_secs_f64() * 1000.0,
        };
        if countdown.is_zero() {
            self.hand_off(t, out);
        }
        true
    }

    /// Asks the router to move the lobby's connected people and its bots. Fewer than `minPlayers` of them fails at once with `players`.
    fn hand_off(&mut self, t: Time, out: &mut Vec<RoomHostFrame>) {
        let movable: Vec<Value> = self
            .presence
            .iter()
            .filter(|p| {
                self.conns.iter().any(|c| c.player == p.player)
                    && !self
                        .lobby
                        .as_ref()
                        .is_some_and(|l| l.left_out.contains(&p.player))
            })
            .map(|p| seat(&p.player, &p.name, &p.status))
            .collect();
        let bots: Vec<Value> = self
            .presence
            .iter()
            .filter(|p| {
                self.lobby
                    .as_ref()
                    .is_some_and(|l| l.bots.contains(&p.player))
            })
            .map(|p| seat(&p.player, &p.name, &p.status))
            .collect();
        let Some(lobby) = &mut self.lobby else {
            return;
        };
        if movable.is_empty() || movable.len() + bots.len() < lobby.settings.min_players {
            let failed = if lobby.left_out.is_empty() {
                "players"
            } else {
                "limit"
            };
            return self.end_handoff(Some(failed));
        }
        lobby.sent = movable
            .iter()
            .filter_map(|p| p["id"].as_str().map(str::to_owned))
            .collect();
        lobby.last_handoff += 1;
        let id = lobby.last_handoff;
        lobby.phase = Phase::HandingOff {
            id,
            deadline: t.now + HANDOFF_DEADLINE,
        };
        lobby.changed = true;
        let handoff = json!({ "players": movable, "bots": bots, "stay": lobby.settings.stay });
        out.push(RoomHostFrame::Handoff {
            room: self.key.clone(),
            generation: self.generation,
            id,
            handoff: handoff.to_string(),
        });
    }

    /// Back to waiting after a handoff, with every ready flag cleared. One that moved its
    /// people moved its bots too, and the bots' wait starts again for those still here.
    fn end_handoff(&mut self, failed: Option<&'static str>) {
        let Some(lobby) = &mut self.lobby else {
            return;
        };
        lobby.phase = Phase::Waiting;
        lobby.ready.clear();
        lobby.failed = failed;
        lobby.changed = true;
        if failed.is_none() {
            let gone = std::mem::take(&mut lobby.bots);
            lobby.bots_at = None;
            for bot in gone {
                if let Some(i) = self.presence.iter().position(|p| p.player == bot) {
                    self.remove_presence(i);
                }
            }
        }
    }

    /// The router's answer to the lobby's handoff. One for an earlier handoff, or after the
    /// deadline, is ignored.
    pub(super) fn lobby_reply(
        &mut self,
        id: u64,
        reply: &str,
        t: Time,
        out: &mut Vec<RoomHostFrame>,
    ) {
        let pending = self
            .lobby
            .as_ref()
            .is_some_and(|l| matches!(l.phase, Phase::HandingOff { id: i, .. } if i == id));
        if !pending {
            return;
        }
        let reply: Value = serde_json::from_str(reply).unwrap_or(Value::Null);
        let sent = self
            .lobby
            .as_ref()
            .map(|l| l.sent.clone())
            .unwrap_or_default();
        // Only people the handoff asked to move can be left out; any other limit fails it.
        let over: Vec<String> = reply["players"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| p.as_str().map(str::to_owned))
            .filter(|p| sent.contains(p))
            .collect();
        if reply["error"] == "limit"
            && !over.is_empty()
            && let Some(lobby) = &mut self.lobby
        {
            lobby.left_out.extend(over);
            self.hand_off(t, out);
            if self.lobby.as_ref().is_some_and(Lobby::handing_off) {
                self.changed(t, out);
                self.announce_lobby(out);
                return;
            }
        } else {
            self.end_handoff(failure(&reply));
        }
        self.restart_bot_wait(t.now);
        self.seat_bots(t.now);
        self.changed(t, out);
        self.announce_lobby(out);
    }

    fn restart_bot_wait(&mut self, now: Duration) {
        let people = self.people().len();
        if let Some(lobby) = &mut self.lobby
            && lobby.bots_at.is_none()
            && people > 0
            && let Some(bots) = &lobby.settings.bots
        {
            lobby.bots_at = Some(now + bots.wait);
        }
    }

    /// Runs the lobby's timers that are due: the countdown's end, the handoff's deadline and
    /// the bots' wait.
    pub(super) fn lobby_due(&mut self, t: Time, out: &mut Vec<RoomHostFrame>) {
        let Some(lobby) = &self.lobby else {
            return;
        };
        match lobby.phase {
            Phase::Countdown { ends, .. } if ends <= t.now => self.hand_off(t, out),
            Phase::HandingOff { deadline, .. } if deadline <= t.now => {
                self.end_handoff(Some("unavailable"));
                self.restart_bot_wait(t.now);
            }
            _ => {}
        }
        let before = self.lobby.as_ref().map_or(0, |l| l.bots.len());
        self.seat_bots(t.now);
        let after = self.lobby.as_ref().map_or(0, |l| l.bots.len());
        if after > before {
            self.lobby_joined_by_bots(t, out);
        }
    }

    /// Bots taking seats count as joins for `full`.
    fn lobby_joined_by_bots(&mut self, t: Time, out: &mut Vec<RoomHostFrame>) {
        let people = self.people().len();
        let full = self.lobby.as_ref().is_some_and(|l| {
            l.settings.start == Start::Full && people + l.bots.len() >= l.settings.max_players
        });
        if full {
            self.try_countdown(t, out);
        }
    }

    /// Answers a lobby call, one `is_call` names, in a lobby.
    pub(super) fn lobby_call(
        &mut self,
        player: &str,
        name: &str,
        args: &Value,
        t: Time,
        out: &mut Vec<RoomHostFrame>,
    ) -> Result<(), String> {
        let leader = self.leader.as_deref() == Some(player);
        let Some(lobby) = self.lobby.as_mut() else {
            return Err(format!("the room has no call {name}"));
        };
        match name {
            "ready" => {
                let Some(ready) = args.as_bool() else {
                    return Err("ready takes true or false".to_owned());
                };
                if lobby.handing_off() {
                    return Err("the lobby is handing off".to_owned());
                }
                let was = lobby.ready.iter().any(|p| p == player);
                if ready && !was {
                    lobby.ready.push(player.to_owned());
                } else if !ready && was {
                    lobby.ready.retain(|p| p != player);
                }
                lobby.changed |= ready != was;
                if !ready
                    && lobby.settings.start == Start::AllReady
                    && matches!(lobby.phase, Phase::Countdown { .. })
                {
                    lobby.phase = Phase::Waiting;
                }
                self.check_lobby(t, out);
                Ok(())
            }
            "start" if !leader => Err("only the leader can start the lobby".to_owned()),
            "start" if lobby.phase != Phase::Waiting => Err("the lobby isn't waiting".to_owned()),
            "start" => {
                if self.try_countdown(t, out) {
                    Ok(())
                } else {
                    Err("the lobby has fewer than its minPlayers".to_owned())
                }
            }
            _ if !leader => Err("only the leader can cancel the countdown".to_owned()),
            _ => match lobby.phase {
                // Every flag goes, so `allReady` doesn't count down again until people ready
                // again.
                Phase::Countdown { .. } => {
                    lobby.phase = Phase::Waiting;
                    lobby.ready.clear();
                    lobby.changed = true;
                    Ok(())
                }
                _ => Err("the lobby isn't counting down".to_owned()),
            },
        }
    }

    /// The `lobby` message for every connection speaking protocol 4 that has had its first
    /// update, when it changed. The others get it with their first update.
    pub(super) fn announce_lobby(&mut self, out: &mut Vec<RoomHostFrame>) {
        let Some(lobby) = &mut self.lobby else {
            return;
        };
        if !std::mem::take(&mut lobby.changed) {
            return;
        }
        let payload = protocol::lobby(&self.lobby_json());
        let told: Vec<_> = self
            .conns
            .iter()
            .filter(|c| !c.fresh)
            .map(|c| c.id)
            .collect();
        for id in told {
            self.send(id, 0, payload.clone(), out);
        }
    }

    pub(super) fn lobby_json(&self) -> String {
        let Some(lobby) = &self.lobby else {
            return String::new();
        };
        let people = self.people();
        lobby.json(people.into_iter().filter(|p| lobby.ready.contains(p)))
    }
}

/// A person or bot as a handoff lists them, with the status they wrote.
fn seat(player: &str, name: &str, status: &str) -> Value {
    let status = serde_json::from_str::<Value>(status).unwrap_or(Value::Null);
    json!({ "id": player, "name": name, "status": status })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use bytes::Bytes;
    use irt_room_link::{ClientHello, ConnectionId, Generation, Open, PlayerId, RoomKey, RoomSize};

    use super::*;
    use crate::protocol::EMPTY_SCHEMA_HASH;
    use crate::schema::{LobbyBots, Schema};

    fn settings(start: Start, countdown: u64, bots: Option<LobbyBots>) -> schema::Lobby {
        schema::Lobby {
            min_players: 2,
            max_players: 3,
            start,
            countdown: Duration::from_secs(countdown),
            stay: false,
            bots,
        }
    }

    fn lobby_room(settings: schema::Lobby) -> Room {
        let schema = Schema {
            lobby: Some(settings),
            ..Schema::empty()
        };
        Room::new(
            RoomKey {
                project: "demo".parse().expect("valid slug"),
                room: "lobby".parse().expect("valid room ID"),
            },
            Generation(1),
            None,
            Duration::ZERO,
            Arc::new(schema),
            RoomSize::Small,
            Bytes::new(),
            &[],
        )
        .expect("no room state to read")
    }

    fn at(secs: f64) -> Time {
        Time {
            now: Duration::from_secs_f64(secs),
            wall_ms: 1_000_000.0 + secs * 1000.0,
        }
    }

    fn open(connection: u64, player: &str) -> Open {
        Open {
            room: RoomKey {
                project: "demo".parse().expect("valid slug"),
                room: "lobby".parse().expect("valid room ID"),
            },
            generation: Generation(1),
            connection: ConnectionId(connection),
            player: PlayerId::try_from(player).expect("valid player ID"),
            meta: json!({ "name": player.to_uppercase() }).to_string(),
            schema_hash: EMPTY_SCHEMA_HASH,
            client: Some(ClientHello {
                protocol: protocol::CLIENT_PROTOCOL,
                resume: Generation(0),
            }),
            slept: false,
            connected_ms: None,
            network: None,
            v10: false,
            handoff: None,
        }
    }

    fn call(id: u64, name: &str, args: &str) -> Bytes {
        irt_room_link::encode_with(|w| {
            w.u8(7)
                .varint(id)
                .string(name)
                .u8(protocol::FLAG_JSON)
                .raw(args.as_bytes());
        })
    }

    /// The last `lobby` message sent to `connection`.
    fn last_lobby(out: &[RoomHostFrame], connection: u64) -> Option<Value> {
        out.iter().rev().find_map(|f| match f {
            RoomHostFrame::Send(s) if s.connection.0 == connection && s.payload[0] == 14 => {
                let mut r = irt_room_link::Reader::new(s.payload.slice(1..));
                serde_json::from_str(&r.string("lobby").expect("a string")).ok()
            }
            _ => None,
        })
    }

    fn handoff(out: &[RoomHostFrame]) -> Option<(u64, Value)> {
        out.iter().find_map(|f| match f {
            RoomHostFrame::Handoff { id, handoff, .. } => {
                Some((*id, serde_json::from_str(handoff).expect("handoff JSON")))
            }
            _ => None,
        })
    }

    /// The answer to call `id` sent to `connection`: true for `reply`, false for `error`.
    fn answered(out: &[RoomHostFrame], connection: u64) -> Option<bool> {
        out.iter().find_map(|f| match f {
            RoomHostFrame::Send(s) if s.connection.0 == connection && s.payload[0] == 10 => {
                Some(true)
            }
            RoomHostFrame::Send(s) if s.connection.0 == connection && s.payload[0] == 11 => {
                Some(false)
            }
            _ => None,
        })
    }

    #[test]
    fn a_message_closes_its_sender_with_4006_and_reaches_nobody() {
        let mut room = lobby_room(settings(Start::AllReady, 5, None));
        let mut out = Vec::new();
        room.open(open(1, "ada"), at(0.0), &mut out);
        room.open(open(2, "bob"), at(0.0), &mut out);
        let relayed = irt_room_link::encode_with(|w| {
            w.u8(2).u8(protocol::FLAG_JSON).raw(b"{}");
        });
        out.clear();
        room.receive(ConnectionId(1), relayed, at(1.0), &mut out);
        assert!(
            out.iter().any(
                |f| matches!(f, RoomHostFrame::Kick(k) if k.connection.0 == 1 && k.code == 4006)
            )
        );
        assert!(
            !out.iter()
                .any(|f| matches!(f, RoomHostFrame::Send(s) if s.payload[0] == 2))
        );

        out.clear();
        room.receive(ConnectionId(2), call(1, "ready", "true"), at(1.0), &mut out);
        assert_eq!(answered(&out, 2), Some(true), "a call still works");
    }

    #[test]
    fn every_person_ready_counts_down_then_hands_off_everyone() {
        let mut room = lobby_room(settings(Start::AllReady, 5, None));
        let mut out = Vec::new();
        room.open(open(1, "ada"), at(0.0), &mut out);
        room.open(open(2, "bob"), at(0.0), &mut out);
        let first = last_lobby(&out, 1).expect("the lobby after the first update");
        assert_eq!(first["phase"], "waiting");
        assert_eq!(
            (first["min"].as_u64(), first["max"].as_u64()),
            (Some(2), Some(3))
        );
        for (c, p) in [(1, "ada"), (2, "bob")] {
            out.clear();
            room.receive(ConnectionId(c), call(1, "ready", "true"), at(1.0), &mut out);
            assert_eq!(answered(&out, c), Some(true), "{p} is ready");
        }
        let counting = last_lobby(&out, 2).expect("the countdown");
        assert_eq!(counting["phase"], "countdown");
        assert_eq!(counting["startsAt"], 1_006_000);
        assert_eq!(counting["ready"], json!(["ada", "bob"]));
        assert_eq!(room.deadline(), Some(Duration::from_secs(6)));

        out.clear();
        room.run_due(at(6.0), &mut out);
        let (id, sent) = handoff(&out).expect("a handoff");
        let ids: Vec<&str> = sent["players"]
            .as_array()
            .expect("players")
            .iter()
            .filter_map(|p| p["id"].as_str())
            .collect();
        assert_eq!(ids, ["ada", "bob"]);
        assert_eq!(sent["players"][0]["name"], "ADA");
        assert_eq!(sent["stay"], false);
        assert_eq!(last_lobby(&out, 1).expect("lobby")["phase"], "handing-off");

        out.clear();
        room.open(open(4, "late"), at(7.0), &mut out);
        assert!(
            out.iter().any(
                |f| matches!(f, RoomHostFrame::Kick(k) if k.connection.0 == 4 && k.code == 4003)
            )
        );

        out.clear();
        room.handoff_reply(id, r#"{"room":"m1","type":"match"}"#, at(7.0), &mut out);
        let after = last_lobby(&out, 1).expect("back to waiting");
        assert_eq!(after["phase"], "waiting");
        assert_eq!(after["ready"], json!([]));
        assert_eq!(after["failed"], Value::Null);
    }

    #[test]
    fn a_failed_or_unanswered_handoff_waits_again_with_failed_set() {
        let mut room = lobby_room(settings(Start::Leader, 0, None));
        let mut out = Vec::new();
        room.open(open(1, "ada"), at(0.0), &mut out);
        room.receive(ConnectionId(1), call(1, "start", "null"), at(0.0), &mut out);
        assert_eq!(
            answered(&out, 1),
            Some(false),
            "one person is under minPlayers"
        );
        room.open(open(2, "bob"), at(0.0), &mut out);
        out.clear();
        room.receive(ConnectionId(2), call(2, "start", "null"), at(0.0), &mut out);
        assert_eq!(answered(&out, 2), Some(false), "bob isn't the leader");
        out.clear();
        room.receive(ConnectionId(1), call(3, "start", "null"), at(1.0), &mut out);
        let (id, _) = handoff(&out).expect("a countdown of 0 hands off at once");
        out.clear();
        room.handoff_reply(id, r#"{"error":"limit"}"#, at(1.0), &mut out);
        assert_eq!(last_lobby(&out, 1).expect("lobby")["failed"], "limit");

        out.clear();
        room.receive(ConnectionId(1), call(4, "start", "null"), at(2.0), &mut out);
        let (late, _) = handoff(&out).expect("another handoff");
        assert_eq!(
            room.deadline(),
            Some(Duration::from_secs(2) + HANDOFF_DEADLINE)
        );
        out.clear();
        room.run_due(at(17.0), &mut out);
        assert_eq!(last_lobby(&out, 1).expect("lobby")["failed"], "unavailable");
        out.clear();
        room.handoff_reply(late, r#"{"room":"m2","type":"match"}"#, at(18.0), &mut out);
        assert!(out.is_empty(), "a late reply is ignored");
    }

    #[test]
    fn a_handoff_refused_for_people_moved_too_often_goes_again_without_them() {
        let mut room = lobby_room(settings(Start::Leader, 0, None));
        let mut out = Vec::new();
        for (c, p) in [(1, "ada"), (2, "bob"), (3, "cy")] {
            room.open(open(c, p), at(0.0), &mut out);
        }
        let ids = |sent: &Value| -> Vec<String> {
            sent["players"]
                .as_array()
                .expect("players")
                .iter()
                .filter_map(|p| p["id"].as_str().map(str::to_owned))
                .collect()
        };
        out.clear();
        room.receive(ConnectionId(1), call(1, "start", "null"), at(1.0), &mut out);
        let (id, sent) = handoff(&out).expect("a handoff");
        assert_eq!(ids(&sent), ["ada", "bob", "cy"]);
        out.clear();
        room.handoff_reply(
            id,
            r#"{"error":"limit","players":["cy"]}"#,
            at(1.0),
            &mut out,
        );
        let (again, sent) = handoff(&out).expect("the handoff again");
        assert_eq!(ids(&sent), ["ada", "bob"]);
        assert_eq!(last_lobby(&out, 1).expect("lobby")["phase"], "handing-off");
        out.clear();
        room.handoff_reply(
            again,
            r#"{"error":"limit","players":["bob"]}"#,
            at(1.0),
            &mut out,
        );
        assert!(handoff(&out).is_none(), "ada alone is under minPlayers");
        let lobby = last_lobby(&out, 1).expect("lobby");
        assert_eq!(
            (&lobby["phase"], &lobby["failed"]),
            (&json!("waiting"), &json!("limit"))
        );

        out.clear();
        room.receive(ConnectionId(1), call(2, "start", "null"), at(2.0), &mut out);
        let (next, sent) = handoff(&out).expect("the next round");
        assert_eq!(
            ids(&sent),
            ["ada", "bob", "cy"],
            "a new round leaves nobody out"
        );
        out.clear();
        room.handoff_reply(
            next,
            r#"{"error":"limit","players":["zed"]}"#,
            at(2.0),
            &mut out,
        );
        assert!(handoff(&out).is_none(), "zed wasn't in the handoff");
        assert_eq!(last_lobby(&out, 1).expect("lobby")["failed"], "limit");
    }

    #[test]
    fn bots_fill_after_the_wait_and_the_last_added_leaves_for_a_person() {
        let bots = LobbyBots {
            wait: Duration::from_secs(20),
            up_to: UpTo::Max,
        };
        let mut room = lobby_room(settings(Start::Full, 5, Some(bots)));
        let mut out = Vec::new();
        room.open(open(1, "ada"), at(0.0), &mut out);
        assert_eq!(room.deadline(), Some(Duration::from_secs(20)));
        out.clear();
        room.run_due(at(20.0), &mut out);
        let full = last_lobby(&out, 1).expect("lobby");
        assert_eq!(full["ready"], json!(["bot:1", "bot:2"]));
        assert_eq!(
            full["phase"], "countdown",
            "bots filling the lobby count for full"
        );
        assert!(
            room.presence
                .iter()
                .any(|p| p.player == "bot:2" && p.name == "Bot 2")
        );

        out.clear();
        room.open(open(2, "bob"), at(21.0), &mut out);
        assert_eq!(
            last_lobby(&out, 1).expect("lobby")["ready"],
            json!(["bot:1"])
        );
        assert!(!room.presence.iter().any(|p| p.player == "bot:2"));

        out.clear();
        room.run_due(at(25.0), &mut out);
        let (_, sent) = handoff(&out).expect("a handoff");
        assert_eq!(sent["bots"][0]["id"], "bot:1");
        assert_eq!(sent["players"].as_array().map(Vec::len), Some(2));
    }

    #[test]
    fn an_unready_person_or_the_leader_stops_the_countdown() {
        let mut room = lobby_room(settings(Start::AllReady, 5, None));
        let mut out = Vec::new();
        room.open(open(1, "ada"), at(0.0), &mut out);
        room.open(open(2, "bob"), at(0.0), &mut out);
        room.receive(ConnectionId(1), call(1, "ready", "true"), at(0.0), &mut out);
        room.receive(ConnectionId(2), call(1, "ready", "true"), at(0.0), &mut out);
        out.clear();
        room.receive(
            ConnectionId(2),
            call(2, "ready", "false"),
            at(1.0),
            &mut out,
        );
        assert_eq!(last_lobby(&out, 1).expect("lobby")["phase"], "waiting");
        room.receive(ConnectionId(2), call(3, "ready", "true"), at(1.0), &mut out);
        out.clear();
        room.receive(
            ConnectionId(1),
            call(4, "cancel", "null"),
            at(2.0),
            &mut out,
        );
        assert_eq!(answered(&out, 1), Some(true));
        let cancelled = last_lobby(&out, 2).expect("lobby");
        assert_eq!(cancelled["phase"], "waiting");
        assert_eq!(
            cancelled["ready"],
            json!([]),
            "cancel clears every ready flag"
        );
        out.clear();
        room.receive(ConnectionId(1), call(5, "ready", "1"), at(2.0), &mut out);
        assert_eq!(answered(&out, 1), Some(false));
    }

    #[test]
    fn after_a_cancel_a_leave_does_not_start_the_countdown_again() {
        let mut room = lobby_room(settings(Start::AllReady, 5, None));
        let mut out = Vec::new();
        for (c, p) in [(1, "ada"), (2, "bob"), (3, "cat")] {
            room.open(open(c, p), at(0.0), &mut out);
        }
        for c in [1, 2, 3] {
            room.receive(ConnectionId(c), call(1, "ready", "true"), at(0.0), &mut out);
        }
        room.receive(
            ConnectionId(1),
            call(2, "cancel", "null"),
            at(1.0),
            &mut out,
        );
        room.receive(ConnectionId(2), call(2, "ready", "true"), at(1.0), &mut out);
        out.clear();
        room.close(ConnectionId(3), 1006, at(2.0), &mut out);
        let after = last_lobby(&out, 1).expect("lobby");
        assert_eq!(after["phase"], "waiting", "ada never readied again");
        assert_eq!(after["ready"], json!(["bob"]));

        out.clear();
        room.receive(ConnectionId(1), call(3, "start", "null"), at(3.0), &mut out);
        assert_eq!(
            answered(&out, 1),
            Some(true),
            "the leader starts under any rule"
        );
        assert_eq!(last_lobby(&out, 2).expect("lobby")["phase"], "countdown");
    }

    #[test]
    fn a_handoff_without_an_answer_keeps_its_bots_and_fails_at_the_deadline() {
        let bots = LobbyBots {
            wait: Duration::ZERO,
            up_to: UpTo::Min,
        };
        let mut room = lobby_room(settings(Start::Leader, 0, Some(bots)));
        let mut out = Vec::new();
        room.open(open(1, "ada"), at(0.0), &mut out);
        room.run_due(at(0.0), &mut out);
        out.clear();
        room.receive(ConnectionId(1), call(1, "start", "null"), at(1.0), &mut out);
        let (_, sent) = handoff(&out).expect("a handoff");
        assert_eq!(sent["bots"][0]["id"], "bot:1");
        out.clear();
        room.open(open(2, "bob"), at(2.0), &mut out);
        assert!(
            room.presence.iter().any(|p| p.player == "bot:1"),
            "a bot listed stays"
        );
        room.run_due(at(16.0), &mut out);
        let failed = last_lobby(&out, 1).expect("lobby");
        assert_eq!(failed["failed"], "unavailable");
        assert_eq!(failed["ready"], json!(["bot:1"]));
    }
}
