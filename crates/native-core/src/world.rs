//! The entities of a native room: owner writes checked against their kind's rules, the
//! native room's calls, ownership, and room state in the standard rooms' format
//! (`packages/room/src/store.ts`).

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use irt_room_link::{Reader, RoomSize, Writer, encode_with};

use crate::protocol::{self, FIRST_ENTITY_ID, Malformed, OP_CHANGE, OP_CORRECT};
use crate::schema::{
    FIRST_KIND, FieldType, Kind, Mode, OnLeave, Schema, Spawn, Value, encoded_size,
};

/// How long `free` ownership holds an entity after its owner changed before granting `own`.
pub const OWN_HOLD: Duration = Duration::from_millis(250);
/// Room state format 2, the oldest a standard room host reads, which has no bans or mutes.
const FORMAT_2: u8 = 2;
const FORMAT_4: u8 = 4;
const STATE_VERSION: u64 = 1;
const SCOPE_ROOM: u8 = 0;
const SCOPE_PRIVATE: u8 = 1;
const SCOPE_BAN: u8 = 2;
const SCOPE_UNBAN: u8 = 3;
const SCOPE_MUTE: u8 = 4;
const SCOPE_UNMUTE: u8 = 5;
const STEPPER_NONE: u8 = 0;
const STEPPER_JSON: u8 = 1;
const STEPPER_BYTES: u8 = 2;

/// What a room's size allows it. Provisional until a benchmark.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SizeLimits {
    pub connections: usize,
    pub entities: usize,
    pub state_bytes: usize,
}

impl SizeLimits {
    pub fn of(size: RoomSize) -> SizeLimits {
        const KB: usize = 1024;
        let (connections, entities, state_bytes) = match size {
            RoomSize::Small => (32, 256, 256 * KB),
            RoomSize::Standard => (64, 1024, 1024 * KB),
            RoomSize::Large => (128, 4096, 4096 * KB),
            RoomSize::ExtraLarge => (256, 4096, 16384 * KB),
        };
        SizeLimits {
            connections,
            entities,
            state_bytes,
        }
    }
}

struct Entity {
    kind: usize,
    /// None for the room.
    owner: Option<String>,
    values: Vec<Value>,
    /// Fields changed since the last state update, in the order they changed.
    changes: Vec<usize>,
    /// While a player owns it, what the owner's copy holds: what it last wrote or was last sent.
    owner_copy: Option<Vec<Value>>,
    /// The tick the room last sent it changed, created or re-owned, for resuming connections.
    changed_at: u64,
    /// The last change of owner, None for none since the room started.
    owned_at: Option<Duration>,
    /// The update that carried its latest change of owner, or its enter: a write its client sent
    /// before applying that update is stale.
    owner_at: u64,
    /// The owner as of that update.
    flushed_owner: Option<String>,
    /// The next write's position is taken without a speed check.
    baseline: bool,
    /// When the position was last applied.
    moved_at: Duration,
    /// The position and its `moved_at` as this tick's writes began, which every write in the
    /// tick is measured from, so writes batched into a tick move it no farther than one would.
    origin: Option<(Vec<f64>, Duration)>,
    /// Which of this tick's lists it's on, so membership costs no scan of them.
    pending: Pending,
    /// Its fields' encoded size, its share of the room state's bytes.
    size: usize,
}

/// The lists of the tick's changes an entity is on.
#[derive(Debug, Clone, Copy, Default)]
struct Pending {
    created: bool,
    dirty: bool,
    moved: bool,
}

/// An owner write that passed the checks made on arrival, to apply at the next tick.
#[derive(Debug)]
pub struct Write {
    player: String,
    id: u64,
    values: Vec<(usize, Value)>,
    /// The last state update the writer's client applied, when it said.
    update: Option<u64>,
}

/// The player making a call, as the room sees them.
pub struct Caller<'a> {
    pub player: &'a str,
    pub leader: bool,
    /// Whether a player has presence, connected or in its grace.
    pub present: &'a dyn Fn(&str) -> bool,
}

/// One tick's output: the store-append batch, and the state update's ops.
#[derive(Default)]
pub struct Flushed {
    pub batch: Option<Bytes>,
    pub leaves: Vec<Bytes>,
    pub enters: Vec<Bytes>,
    pub changes: Vec<Bytes>,
    pub owners: Vec<Bytes>,
    /// For the connections of each player an entity left, its owner op and then a change with
    /// the writable fields the update's changes leave out, ahead of those changes: a client
    /// ignores changes to writable fields of an entity it owns, and keeps what it last wrote,
    /// which the room may have refused or not yet received.
    pub released: Vec<(String, Bytes)>,
    /// Corrections, each for the connections of its player.
    pub corrections: Vec<(String, Bytes)>,
}

pub struct World {
    schema: Arc<Schema>,
    limits: SizeLimits,
    tick: Duration,
    entities: BTreeMap<u64, Entity>,
    next_id: u64,
    created: Vec<u64>,
    deleted: Vec<u64>,
    dirty: Vec<u64>,
    moved: Vec<u64>,
    written: BTreeSet<u64>,
    /// Entities of each kind, by kind index from FIRST_KIND.
    counts: Vec<usize>,
    state_bytes: usize,
    /// Owners from saved room state who haven't connected since the wake, and when they count
    /// as having left.
    absent: HashMap<String, Duration>,
    clamps: u64,
}

impl World {
    pub fn new(schema: Arc<Schema>, size: RoomSize) -> World {
        let tick = Duration::from_nanos(1_000_000_000 / u64::from(schema.tick_rate));
        let kinds = schema.kinds.len();
        World {
            schema,
            limits: SizeLimits::of(size),
            tick,
            entities: BTreeMap::new(),
            next_id: FIRST_ENTITY_ID,
            created: Vec::new(),
            deleted: Vec::new(),
            dirty: Vec::new(),
            moved: Vec::new(),
            written: BTreeSet::new(),
            counts: vec![0; kinds],
            state_bytes: 0,
            absent: HashMap::new(),
            clamps: 0,
        }
    }

    /// The world saved in `base` and `log`, read with the kinds the base declares and matched to
    /// the schema's by kind and field name. An owner who doesn't connect by `absent_until`
    /// counts as having left.
    pub fn restore(
        schema: Arc<Schema>,
        size: RoomSize,
        base: Bytes,
        log: &[Bytes],
        now: Duration,
        absent_until: Duration,
    ) -> Result<World, Malformed> {
        let mut world = World::new(schema, size);
        if base.is_empty() && log.is_empty() {
            return Ok(world);
        }
        let saved = Saved::decode(base, log)?;
        world.next_id = saved.next_id.max(FIRST_ENTITY_ID);
        for (id, (kind, owner, values)) in saved.entities {
            let (name, fields) = &saved.kinds[kind];
            let Some(k) = world.schema.kind_named(name) else {
                continue;
            };
            let current = &world.schema.kinds[k];
            let values: Vec<Value> = current
                .fields
                .iter()
                .map(|f| {
                    fields
                        .iter()
                        .position(|(n, t)| *n == f.name && *t == f.ty)
                        .map_or_else(|| f.default_value(), |i| values[i].clone())
                })
                .collect();
            let owner = (!owner.is_empty()).then_some(owner);
            if let Some(o) = &owner {
                world.absent.insert(o.clone(), absent_until);
            }
            let size = encoded_size(current, &values);
            world.state_bytes += size;
            world.counts[k] += 1;
            world.next_id = world.next_id.max(id + 1);
            world.entities.insert(
                id,
                Entity {
                    kind: k,
                    flushed_owner: owner.clone(),
                    owner,
                    values,
                    changes: Vec::new(),
                    owner_copy: None,
                    changed_at: 0,
                    owned_at: None,
                    owner_at: 0,
                    baseline: true,
                    moved_at: now,
                    origin: None,
                    pending: Pending::default(),
                    size,
                },
            );
        }
        Ok(world)
    }

    /// Clamps counted since the last call.
    pub fn take_clamps(&mut self) -> u64 {
        std::mem::take(&mut self.clamps)
    }

    pub fn contains(&self, id: u64) -> bool {
        self.entities.contains_key(&id)
    }

    /// When an owner from saved room state counts as having left, if any still may.
    pub fn deadline(&self) -> Option<Duration> {
        self.absent.values().min().copied()
    }

    /// Owners from saved room state whose time to connect ran out.
    pub fn due_absent(&mut self, now: Duration) -> Vec<String> {
        let mut due: Vec<String> = self
            .absent
            .iter()
            .filter(|(_, at)| **at <= now)
            .map(|(p, _)| p.clone())
            .collect();
        due.sort();
        for p in &due {
            self.absent.remove(p);
        }
        due
    }

    /// A player's presence started: it creates their `self` entities.
    pub fn join(&mut self, player: &str, now: Duration) {
        self.absent.remove(player);
        for k in 0..self.schema.kinds.len() {
            let kind = &self.schema.kinds[k];
            if kind.spawn != Spawn::Own || self.owns_kind(player, k) {
                continue;
            }
            let mut values = kind.defaults();
            clamp_ranges(kind, &mut values);
            if self.fits(kind, &values).is_ok() {
                self.create(k, values, Some(player.to_owned()), now);
            }
        }
    }

    /// A player's presence ended: its entities go as their kinds' `onLeave` says.
    pub fn leave(&mut self, player: &str, leader: Option<&str>, now: Duration) {
        let owned: Vec<u64> = self
            .entities
            .iter()
            .filter(|(_, e)| e.owner.as_deref() == Some(player))
            .map(|(id, _)| *id)
            .collect();
        for id in owned {
            let kind = &self.schema.kinds[self.entities[&id].kind];
            match kind.on_leave {
                OnLeave::Room => self.set_owner(id, None, now),
                OnLeave::Leader => {
                    let to = leader.filter(|l| *l != player).map(str::to_owned);
                    self.set_owner(id, to, now);
                }
                OnLeave::Delete => self.delete(id),
            }
        }
    }

    /// Takes an owner write as it arrives: a write to an entity the player doesn't own is
    /// dropped unread, as in any room. The owner's copy now holds what it sent, so a write
    /// refused here or changed by the limits draws a correction. `update` is the last state
    /// update the writer's client applied, and a write sent before the one that carried the
    /// entity's latest change of owner is stale, refused as one that fails a check.
    pub fn receive(
        &mut self,
        player: &str,
        id: u64,
        changes: Bytes,
        update: Option<u64>,
    ) -> Result<Option<Write>, Malformed> {
        let Some(e) = self.entities.get_mut(&id) else {
            return Ok(None);
        };
        if e.owner.as_deref() != Some(player) {
            return Ok(None);
        }
        let decoded = protocol::decode_changes(&self.schema.kinds[e.kind], changes)?;
        let copy = e.owner_copy.get_or_insert_with(|| e.values.clone());
        for (i, v) in &decoded.values {
            copy[*i] = v.clone();
        }
        let stale = update.is_some_and(|u| u < e.owner_at);
        self.written.insert(id);
        Ok(
            (decoded.ok && !stale && !decoded.values.is_empty()).then(|| Write {
                player: player.to_owned(),
                id,
                values: decoded.values,
                update,
            }),
        )
    }

    /// The player who owns an entity, None for the room or no such entity.
    pub fn owner_of(&self, id: u64) -> Option<&str> {
        self.entities.get(&id)?.owner.as_deref()
    }

    /// Applies a write at the tick, if its player still owns the entity, under the limits.
    pub fn apply(&mut self, w: Write, now: Duration) {
        let Some(e) = self.entities.get(&w.id) else {
            return;
        };
        if e.owner.as_deref() != Some(w.player.as_str()) || w.update.is_some_and(|u| u < e.owner_at)
        {
            return;
        }
        let kind = &self.schema.kinds[e.kind];
        let mut next = e.values.clone();
        let mut clamped = false;
        let mut moves = false;
        // Changes go out in the order the write made them, as in the TypeScript runtime.
        let mut order: Vec<usize> = Vec::with_capacity(w.values.len());
        for (i, v) in w.values {
            if !order.contains(&i) {
                order.push(i);
            }
            moves |= kind.position.contains(&i);
            let f = &kind.fields[i];
            next[i] = match f.range {
                Some(range) => {
                    let c = clamp(f.ty, &v, range);
                    clamped |= !c.same(&v);
                    c
                }
                None => v,
            };
        }
        let mut baseline = e.baseline;
        let mut moved_at = e.moved_at;
        let mut origin = e.origin.clone();
        if moves {
            let old: Vec<f64> = kind
                .position
                .iter()
                .map(|&i| number(&e.values[i]))
                .collect();
            let new: Vec<f64> = kind.position.iter().map(|&i| number(&next[i])).collect();
            let (from, since) = origin.clone().unwrap_or((old, e.moved_at));
            origin = Some((from.clone(), since));
            if new.iter().any(|n| !n.is_finite()) {
                for &i in &kind.position {
                    next[i] = e.values[i].clone();
                }
                clamped = true;
            } else if baseline {
                baseline = false;
                origin = Some((new, now));
            } else if let Some(speed) = kind.speed {
                let elapsed = now.saturating_sub(since).max(self.tick);
                let allowed = speed * elapsed.as_secs_f64();
                let distance = from
                    .iter()
                    .zip(&new)
                    .map(|(a, b)| (b - a) * (b - a))
                    .sum::<f64>()
                    .sqrt();
                if distance > allowed {
                    let scale = allowed / distance;
                    for (j, &i) in kind.position.iter().enumerate() {
                        let v = from[j] + (new[j] - from[j]) * scale;
                        next[i] = Value::number(kind.fields[i].ty, v);
                    }
                    clamped = true;
                }
            }
            moved_at = now;
        }
        let size = encoded_size(kind, &next);
        let state_bytes = self.state_bytes - e.size + size;
        if size > kind.bytes || state_bytes > self.limits.state_bytes {
            self.clamps += 1;
            return;
        }
        if clamped {
            self.clamps += 1;
        }
        self.state_bytes = state_bytes;
        let e = self
            .entities
            .get_mut(&w.id)
            .expect("the entity was found above");
        e.baseline = baseline;
        e.moved_at = moved_at;
        e.origin = origin;
        e.size = size;
        for i in order {
            if !next[i].same(&e.values[i]) {
                e.values[i] = next[i].clone();
                if !e.changes.contains(&i) {
                    e.changes.push(i);
                }
            }
        }
        if !e.changes.is_empty() && !e.pending.dirty {
            e.pending.dirty = true;
            self.dirty.push(w.id);
        }
    }

    /// Runs a native room's call other than `lead`: the reply's JSON, or why it was refused.
    pub fn call(
        &mut self,
        caller: &Caller<'_>,
        name: &str,
        args: &serde_json::Value,
        now: Duration,
    ) -> Result<String, String> {
        match name {
            "spawn" => self.spawn(caller, args, now).map(|id| id.to_string()),
            "delete" => {
                let id = self.owned(caller.player, args)?;
                self.delete(id);
                Ok("null".to_owned())
            }
            "release" => {
                let id = self.owned(caller.player, args)?;
                self.set_owner(id, None, now);
                Ok("null".to_owned())
            }
            "own" => {
                let id = entity_id(args)?;
                let e = self
                    .entities
                    .get(&id)
                    .ok_or_else(|| format!("entity {id} doesn't exist"))?;
                if e.owner.as_deref() == Some(caller.player) {
                    return Ok("null".to_owned());
                }
                let kind = &self.schema.kinds[e.kind];
                match kind.mode {
                    Mode::Unowned => {
                        return Err(format!("{} entities are always the room's", kind.name));
                    }
                    Mode::Fixed if e.owner.is_some() => {
                        return Err(format!("entity {id} is another player's"));
                    }
                    Mode::Free if e.owned_at.is_some_and(|at| now < at + OWN_HOLD) => {
                        return Err(format!("entity {id} changed owner within 250 ms"));
                    }
                    _ => {}
                }
                self.set_owner(id, Some(caller.player.to_owned()), now);
                Ok("null".to_owned())
            }
            "give" => {
                let (id, player) = match args {
                    serde_json::Value::Object(o) => (
                        o.get("id").unwrap_or(&serde_json::Value::Null),
                        o.get("player").and_then(|p| p.as_str()),
                    ),
                    _ => (&serde_json::Value::Null, None),
                };
                let Some(player) = player else {
                    return Err("give takes {\"id\", \"player\"}".to_owned());
                };
                let id = self.owned(caller.player, id)?;
                if !(caller.present)(player) {
                    return Err(format!("{player} isn't in the room"));
                }
                self.set_owner(id, Some(player.to_owned()), now);
                Ok("null".to_owned())
            }
            _ => Err(format!(
                "the room has no call {}",
                serde_json::Value::from(name)
            )),
        }
    }

    fn spawn(
        &mut self,
        caller: &Caller<'_>,
        args: &serde_json::Value,
        now: Duration,
    ) -> Result<u64, String> {
        let usage = || "spawn takes {\"kind\", \"values\"}".to_owned();
        let args = args.as_object().ok_or_else(usage)?;
        let name = args
            .get("kind")
            .and_then(|k| k.as_str())
            .ok_or_else(usage)?;
        let k = self
            .schema
            .kind_named(name)
            .ok_or_else(|| format!("the room has no kind {name}"))?;
        let kind = &self.schema.kinds[k];
        match kind.spawn {
            Spawn::Anyone => {}
            Spawn::Leader if caller.leader => {}
            Spawn::Leader => return Err(format!("only the leader can spawn {name}")),
            Spawn::Own | Spawn::Room => return Err(format!("players can't spawn {name}")),
        }
        if let Some(max) = kind.max
            && self.counts[k] >= max
        {
            return Err(format!("the room has {max} {name}, the most it allows"));
        }
        let mut values = kind.defaults();
        match args.get("values") {
            None | Some(serde_json::Value::Null) => {}
            Some(serde_json::Value::Object(given)) => {
                for (field, v) in given {
                    let i = kind
                        .fields
                        .iter()
                        .position(|f| f.name == *field)
                        .ok_or_else(|| format!("{name} has no field {field}"))?;
                    values[i] = kind.fields[i]
                        .from_json(v)
                        .map_err(|e| format!("{name}.{field} {e}"))?;
                }
            }
            Some(_) => return Err(usage()),
        }
        clamp_ranges(kind, &mut values);
        self.fits(kind, &values)?;
        let owner = (kind.mode != Mode::Unowned).then(|| caller.player.to_owned());
        Ok(self.create(k, values, owner, now))
    }

    /// Whether one more entity with these values fits the room's limits.
    fn fits(&self, kind: &Kind, values: &[Value]) -> Result<(), String> {
        if self.entities.len() >= self.limits.entities {
            let n = self.limits.entities;
            return Err(format!(
                "the room has {n} entities, the most its size allows"
            ));
        }
        let size = encoded_size(kind, values);
        if size > kind.bytes {
            let limit = kind.bytes;
            return Err(format!(
                "the entity is {size} bytes; {} allows {limit}",
                kind.name
            ));
        }
        if self.state_bytes + size > self.limits.state_bytes {
            return Err("the room state would be over its size's limit".to_owned());
        }
        Ok(())
    }

    fn owns_kind(&self, player: &str, kind: usize) -> bool {
        self.entities
            .values()
            .any(|e| e.kind == kind && e.owner.as_deref() == Some(player))
    }

    /// The entity `args` names, if `player` owns it.
    fn owned(&self, player: &str, args: &serde_json::Value) -> Result<u64, String> {
        let id = entity_id(args)?;
        match self.entities.get(&id) {
            None => Err(format!("entity {id} doesn't exist")),
            Some(e) if e.owner.as_deref() != Some(player) => {
                Err(format!("entity {id} isn't yours"))
            }
            Some(_) => Ok(id),
        }
    }

    fn create(
        &mut self,
        kind: usize,
        values: Vec<Value>,
        owner: Option<String>,
        now: Duration,
    ) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        let size = encoded_size(&self.schema.kinds[kind], &values);
        self.state_bytes += size;
        self.entities.insert(
            id,
            Entity {
                kind,
                owner,
                values,
                changes: Vec::new(),
                owner_copy: None,
                changed_at: 0,
                owned_at: Some(now),
                owner_at: 0,
                flushed_owner: None,
                baseline: true,
                moved_at: now,
                origin: None,
                pending: Pending {
                    created: true,
                    ..Pending::default()
                },
                size,
            },
        );
        self.created.push(id);
        self.counts[kind] += 1;
        id
    }

    fn delete(&mut self, id: u64) {
        let Some(e) = self.entities.remove(&id) else {
            return;
        };
        self.state_bytes -= e.size;
        self.counts[e.kind] -= 1;
        // The tick's lists may still name it; the flush skips what no longer exists.
        if !e.pending.created {
            self.deleted.push(id);
        }
        self.written.remove(&id);
    }

    fn set_owner(&mut self, id: u64, owner: Option<String>, now: Duration) {
        let Some(e) = self.entities.get_mut(&id) else {
            return;
        };
        if e.owner == owner {
            return;
        }
        e.owner = owner;
        e.owned_at = Some(now);
        e.baseline = true;
        if !e.pending.created && !e.pending.moved {
            e.pending.moved = true;
            self.moved.push(id);
        }
    }

    /// Ends a tick: the store-append batch and the state update's ops, with corrections for
    /// owners whose copies differ from the room's values.
    pub fn flush(&mut self, update: u64, tick: u64, wall_ms: f64) -> Flushed {
        let mut out = Flushed::default();
        let mut store = Vec::new();
        for &id in &self.deleted {
            let op = protocol::leave(id);
            store.push(op.clone());
            out.leaves.push(op);
        }
        for &id in &self.created {
            let Some(e) = self.entities.get_mut(&id) else {
                continue;
            };
            e.changed_at = update;
            e.owner_at = update;
            e.flushed_owner.clone_from(&e.owner);
            e.changes.clear();
            let kind = &self.schema.kinds[e.kind];
            let op = protocol::enter(
                FIRST_KIND + e.kind as u64,
                kind,
                id,
                e.owner.as_deref().unwrap_or(""),
                &e.values,
            );
            store.push(op.clone());
            out.enters.push(op);
        }
        // Before the changes are cleared, which the change sent with each owner op leaves out.
        let mut left = BTreeSet::new();
        for &id in &self.moved {
            let Some(e) = self.entities.get(&id) else {
                continue;
            };
            let Some(before) = e
                .flushed_owner
                .clone()
                .filter(|b| e.owner.as_ref() != Some(b))
            else {
                continue;
            };
            left.insert(id);
            let kind = &self.schema.kinds[e.kind];
            let op = protocol::owner(id, e.owner.as_deref().unwrap_or(""));
            out.released.push((before.clone(), op));
            let fields: Vec<usize> = (0..kind.fields.len())
                .filter(|&i| kind.fields[i].writable && !e.changes.contains(&i))
                .collect();
            if !fields.is_empty() {
                let op = protocol::change(OP_CHANGE, id, kind, &e.values, &fields);
                out.released.push((before, op));
            }
        }
        for &id in &self.dirty {
            let Some(e) = self.entities.get_mut(&id).filter(|e| !e.pending.created) else {
                continue;
            };
            e.changed_at = update;
            let kind = &self.schema.kinds[e.kind];
            let op = protocol::change(OP_CHANGE, id, kind, &e.values, &e.changes);
            e.changes.clear();
            store.push(op.clone());
            out.changes.push(op);
        }
        for &id in &self.moved {
            let Some(e) = self.entities.get_mut(&id) else {
                continue;
            };
            e.changed_at = update;
            // An owner that came back between two updates moves nothing: its client never saw it go.
            if e.flushed_owner != e.owner {
                e.owner_at = update;
                e.flushed_owner.clone_from(&e.owner);
            }
            let op = protocol::owner(id, e.owner.as_deref().unwrap_or(""));
            store.push(op.clone());
            out.owners.push(op);
        }
        for &id in &self.written {
            let Some(e) = self
                .entities
                .get_mut(&id)
                .filter(|e| !e.pending.created && !left.contains(&id))
            else {
                continue;
            };
            // An owner the entity came back to still holds its copy, and is corrected against it.
            let (Some(owner), Some(copy)) = (&e.owner, &mut e.owner_copy) else {
                continue;
            };
            let kind = &self.schema.kinds[e.kind];
            let fixes: Vec<usize> = (0..kind.fields.len())
                .filter(|&i| kind.fields[i].writable && !e.values[i].same(&copy[i]))
                .collect();
            if fixes.is_empty() {
                continue;
            }
            for &i in &fixes {
                copy[i] = e.values[i].clone();
            }
            let op = protocol::change(OP_CORRECT, id, kind, &e.values, &fixes);
            out.corrections.push((owner.clone(), op));
        }
        for id in self.created.iter().chain(&self.moved) {
            if let Some(e) = self.entities.get_mut(id) {
                e.owner_copy = e.owner.as_ref().map(|_| e.values.clone());
                e.pending = Pending::default();
            }
        }
        if !store.is_empty() {
            out.batch = Some(encode_with(|w| {
                protocol::put_f64(w, wall_ms);
                w.varint(tick).varint(self.next_id);
                for op in &store {
                    w.u8(SCOPE_ROOM).raw(op);
                }
            }));
        }
        for id in self.written.iter().chain(&self.dirty) {
            if let Some(e) = self.entities.get_mut(id) {
                e.origin = None;
                e.pending = Pending::default();
            }
        }
        self.created.clear();
        self.deleted.clear();
        self.dirty.clear();
        self.moved.clear();
        self.written.clear();
        out
    }

    /// The enters of a connection's first update: every entity, or after a resume from `tick`
    /// those the client doesn't hold, changed at or after it, or `player` owns. The player's
    /// copies of its entities are then what it's sent.
    pub fn first_update(
        &mut self,
        player: &str,
        resume: Option<(u64, &BTreeSet<u64>)>,
    ) -> Vec<Bytes> {
        let mut ops = Vec::new();
        for (&id, e) in &mut self.entities {
            let mine = e.owner.as_deref() == Some(player);
            let send = resume
                .is_none_or(|(update, held)| !held.contains(&id) || e.changed_at > update || mine);
            if send {
                let kind = &self.schema.kinds[e.kind];
                let owner = e.owner.as_deref().unwrap_or("");
                ops.push(protocol::enter(
                    FIRST_KIND + e.kind as u64,
                    kind,
                    id,
                    owner,
                    &e.values,
                ));
            }
            if mine {
                e.owner_copy = Some(e.values.clone());
            }
        }
        ops
    }

    /// The room state's base, format 2 with the schema's kinds and the entities' owners.
    pub fn base(&self, tick: u64, wall_ms: f64) -> Bytes {
        encode_with(|w| {
            w.u8(FORMAT_2).varint(STATE_VERSION).varint(tick);
            protocol::put_f64(w, wall_ms);
            w.varint(self.next_id);
            w.varint(FIRST_KIND + self.schema.kinds.len() as u64);
            w.string("state").varint(0).string("private").varint(0);
            for k in &self.schema.kinds {
                w.string(&k.name).varint(k.fields.len() as u64);
                for f in &k.fields {
                    w.string(&f.name).string(f.ty.name());
                }
            }
            w.varint(0).varint(self.entities.len() as u64);
            for (&id, e) in &self.entities {
                let kind = &self.schema.kinds[e.kind];
                w.varint(FIRST_KIND + e.kind as u64)
                    .varint(id)
                    .string(e.owner.as_deref().unwrap_or(""));
                write_values(w, kind, &e.values);
            }
            w.u8(STEPPER_NONE);
        })
    }
}

fn write_values(w: &mut Writer<'_>, kind: &Kind, values: &[Value]) {
    for (f, v) in kind.fields.iter().zip(values) {
        v.write(f.ty, w);
    }
}

fn entity_id(args: &serde_json::Value) -> Result<u64, String> {
    args.as_u64()
        .ok_or_else(|| "the call takes an entity ID".to_owned())
}

fn number(v: &Value) -> f64 {
    v.as_f64().expect("position fields are numeric")
}

/// A numeric value clamped into `[min, max]`, as the client's copy would hold it. NaN goes to
/// `min`.
fn clamp(ty: FieldType, v: &Value, (min, max): (f64, f64)) -> Value {
    match v {
        Value::Int(i) => {
            let (lo, hi) = (min.ceil() as i64, max.floor() as i64);
            Value::Int(if *i < lo {
                lo
            } else if *i > hi {
                hi
            } else {
                *i
            })
        }
        Value::F32(f) if f.is_nan() || f64::from(*f) < min => Value::number(ty, min),
        Value::F32(f) if f64::from(*f) > max => Value::number(ty, max),
        Value::F64(f) if f.is_nan() || *f < min => Value::F64(min),
        Value::F64(f) if *f > max => Value::F64(max),
        v => v.clone(),
    }
}

/// Clamps every ranged field.
fn clamp_ranges(kind: &Kind, values: &mut [Value]) {
    for (f, v) in kind.fields.iter().zip(values.iter_mut()) {
        if let Some(range) = f.range {
            *v = clamp(f.ty, v, range);
        }
    }
}

/// Room state as a base and log hold it, in the kinds the base declares.
struct Saved {
    /// Each kind's name and fields, by kind index.
    kinds: Vec<(String, Vec<(String, FieldType)>)>,
    next_id: u64,
    /// Entities by ID: kind index, owner ("" for the room), values.
    entities: BTreeMap<u64, (usize, String, Vec<Value>)>,
}

impl Saved {
    /// Decodes room state as `decodeRoomState` does. Private state, a stepper's state, bans and
    /// mutes, which a standard room may have saved, are read past.
    fn decode(base: Bytes, log: &[Bytes]) -> Result<Saved, Malformed> {
        let mut r = Reader::new(base);
        let format = r.u8()?;
        if !(FORMAT_2..=FORMAT_4).contains(&format) {
            return Err(Malformed("room state format isn't supported"));
        }
        r.varint()?;
        r.varint()?;
        protocol::f64(&mut r)?;
        let mut saved = Saved {
            kinds: Vec::new(),
            next_id: r.varint()?,
            entities: BTreeMap::new(),
        };
        let n = r.varint()?;
        for _ in 0..n {
            let name = r.string("kind name")?;
            let mut fields = Vec::new();
            for _ in 0..r.varint()? {
                let field = r.string("field name")?;
                let ty = FieldType::parse(&r.string("field type")?)
                    .ok_or(Malformed("unknown field type in room state"))?;
                fields.push((field, ty));
            }
            saved.kinds.push((name, fields));
        }
        if saved.kinds.len() < 2 {
            return Err(Malformed("room state has no shared or private kind"));
        }
        saved.read_values(&mut r, 0)?;
        for _ in 0..r.varint()? {
            r.string("player")?;
            protocol::f64(&mut r)?;
            saved.read_values(&mut r, 1)?;
        }
        for _ in 0..r.varint()? {
            let kind = saved.kind_index(r.varint()?)?;
            let id = r.varint()?;
            let owner = r.string("owner")?;
            let values = saved.read_values(&mut r, kind)?;
            saved.entities.insert(id, (kind, owner, values));
        }
        match r.u8()? {
            STEPPER_NONE => {}
            STEPPER_JSON | STEPPER_BYTES => {
                r.bytes()?;
            }
            _ => return Err(Malformed("unknown stepper state kind")),
        }
        if format >= 3 {
            for _ in 0..r.varint()? {
                read_ban(&mut r)?;
            }
        }
        if format >= FORMAT_4 {
            for _ in 0..r.varint()? {
                r.string("player")?;
                protocol::f64(&mut r)?;
            }
        }
        r.end()?;
        for batch in log {
            saved.apply(batch.clone())?;
        }
        Ok(saved)
    }

    fn kind_index(&self, index: u64) -> Result<usize, Malformed> {
        usize::try_from(index)
            .ok()
            .filter(|&i| i < self.kinds.len())
            .ok_or(Malformed("unknown entity kind in room state"))
    }

    fn read_values(&self, r: &mut Reader, kind: usize) -> Result<Vec<Value>, Malformed> {
        self.kinds[kind]
            .1
            .iter()
            .map(|(_, ty)| ty.read(r))
            .collect()
    }

    fn apply(&mut self, batch: Bytes) -> Result<(), Malformed> {
        let mut b = Reader::new(batch);
        protocol::f64(&mut b)?;
        b.varint()?;
        self.next_id = b.varint()?;
        while b.remaining() > 0 {
            match b.u8()? {
                SCOPE_ROOM => self.op(&mut b, false)?,
                SCOPE_PRIVATE => {
                    b.string("player")?;
                    self.op(&mut b, true)?;
                }
                SCOPE_BAN => read_ban(&mut b)?,
                SCOPE_UNBAN | SCOPE_UNMUTE => {
                    b.string("player")?;
                }
                SCOPE_MUTE => {
                    b.string("player")?;
                    protocol::f64(&mut b)?;
                }
                _ => return Err(Malformed("unknown room state log scope")),
            }
        }
        Ok(())
    }

    fn op(&mut self, r: &mut Reader, private: bool) -> Result<(), Malformed> {
        match r.u8()? {
            protocol::OP_ENTER => {
                let kind = self.kind_index(r.varint()?)?;
                let id = r.varint()?;
                let owner = r.string("owner")?;
                let values = self.read_values(r, kind)?;
                if !private {
                    self.entities.insert(id, (kind, owner, values));
                }
            }
            OP_CHANGE | OP_CORRECT => {
                let id = r.varint()?;
                let body = r.bytes()?;
                let target = if private || id == protocol::SHARED_ID {
                    None
                } else {
                    Some(
                        self.entities
                            .get_mut(&id)
                            .ok_or(Malformed("room state log changes a missing entity"))?,
                    )
                };
                if let Some((kind, _, values)) = target {
                    apply_changes(&self.kinds[*kind].1, values, body)?;
                }
            }
            protocol::OP_OWNER => {
                let id = r.varint()?;
                let owner = r.string("owner")?;
                let e = self
                    .entities
                    .get_mut(&id)
                    .ok_or(Malformed("room state log changes a missing entity's owner"))?;
                e.1 = owner;
            }
            protocol::OP_LEAVE => {
                self.entities.remove(&r.varint()?);
            }
            _ => return Err(Malformed("unknown state op in room state")),
        }
        Ok(())
    }
}

fn read_ban(r: &mut Reader) -> Result<(), Malformed> {
    r.string("player")?;
    r.string("reason")?;
    protocol::f64(r)?;
    Ok(())
}

/// Applies `encodeChanges` output, patches included, to values of the saved kind `fields`.
fn apply_changes(
    fields: &[(String, FieldType)],
    values: &mut [Value],
    body: Bytes,
) -> Result<(), Malformed> {
    let mut r = Reader::new(body);
    for _ in 0..r.varint()? {
        let tag = r.varint()?;
        let i = usize::try_from(tag / 2)
            .ok()
            .filter(|&i| i < fields.len())
            .ok_or(Malformed("unknown field in room state"))?;
        if tag % 2 == 0 {
            values[i] = fields[i].1.read(&mut r)?;
            continue;
        }
        let mut current = match &values[i] {
            Value::Bytes(b) => b.to_vec(),
            _ => return Err(Malformed("a patch to a field that isn't bytes")),
        };
        for _ in 0..r.varint()? {
            let offset = usize::try_from(r.varint()?)
                .ok()
                .filter(|&o| o <= crate::schema::MAX_BYTES_FIELD)
                .ok_or(Malformed("a patch past the bytes field limit"))?;
            let bytes = r.bytes()?;
            let end = offset + bytes.len();
            if current.len() < end {
                current.resize(end, 0);
            }
            current[offset..end].copy_from_slice(&bytes);
        }
        values[i] = Value::Bytes(current.into());
    }
    r.end()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::{Value as Json, json};

    use super::*;
    use crate::protocol::{ClientMessage, decode_client};
    use crate::schema::{Field, Types};

    const VECTORS: &str = include_str!("../../../tests/vectors/native-entities.json");
    const SEC: Duration = Duration::from_secs(1);

    fn vectors() -> Json {
        serde_json::from_str(VECTORS).expect("valid vectors")
    }

    fn unhex(v: &Json) -> Bytes {
        let s = v.as_str().expect("a hex string");
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex"))
            .collect()
    }

    /// The vectors' manifest type: `thing` with every field type and a speed of 10 over x and
    /// y, and `item` with `free` ownership, `max` 3 and type in [1, 5].
    fn vector_schema() -> Arc<Schema> {
        let manifest = vectors()["manifest"].to_string();
        let types = Types::parse(manifest.as_bytes()).expect("valid manifest");
        types.get("default").expect("a native type")
    }

    fn kind(name: &str, fields: &[(&str, FieldType)]) -> Kind {
        Kind {
            name: name.to_owned(),
            fields: fields
                .iter()
                .map(|&(name, ty)| Field {
                    name: name.to_owned(),
                    ty,
                    writable: true,
                    range: None,
                    initial: None,
                    max: None,
                })
                .collect(),
            spawn: Spawn::Anyone,
            max: None,
            mode: Mode::Fixed,
            on_leave: OnLeave::Room,
            position: Vec::new(),
            speed: None,
            bytes: crate::schema::MAX_ENTITY,
        }
    }

    fn schema(kinds: Vec<Kind>) -> Arc<Schema> {
        Arc::new(Schema {
            hash: 1,
            kinds,
            tick_rate: 20,
            size: None,
            lobby: None,
        })
    }

    fn call(
        w: &mut World,
        player: &str,
        leader: bool,
        name: &str,
        args: Json,
        now: Duration,
    ) -> Result<String, String> {
        let present = |p: &str| ["alice", "bob"].contains(&p);
        let caller = Caller {
            player,
            leader,
            present: &present,
        };
        w.call(&caller, name, &args, now)
    }

    fn spawn(w: &mut World, player: &str, kind: &str, values: Json) -> u64 {
        call(
            w,
            player,
            false,
            "spawn",
            json!({ "kind": kind, "values": values }),
            Duration::ZERO,
        )
        .expect("spawn granted")
        .parse()
        .expect("an entity ID")
    }

    fn owner(w: &World, id: u64) -> Option<&str> {
        w.entities[&id].owner.as_deref()
    }

    /// Changes as `encodeChanges` writes them, for fields of type f32 or u8.
    fn changes(fields: &[(u64, Value)], kind: &Kind) -> Bytes {
        encode_with(|w| {
            w.varint(fields.len() as u64);
            for (i, v) in fields {
                w.varint(i * 2);
                v.write(kind.fields[*i as usize].ty, w);
            }
        })
    }

    fn write(w: &mut World, player: &str, id: u64, fields: &[(u64, Value)], now: Duration) {
        let kind = w.schema.kinds[w.entities[&id].kind].clone();
        if let Some(q) = w
            .receive(player, id, changes(fields, &kind), None)
            .expect("a valid write")
        {
            w.apply(q, now);
        }
    }

    #[test]
    fn entities_ops_and_room_state_match_the_typescript_encoders() {
        let v = vectors();
        let batches: Vec<Bytes> = v["batches"]
            .as_array()
            .expect("batches")
            .iter()
            .map(unhex)
            .collect();
        let mut w = World::new(vector_schema(), RoomSize::Small);
        assert_eq!(spawn(&mut w, "alice", "thing", v["spawnValues"].clone()), 2);
        let f = w.flush(1, 1, 1000.0);
        assert_eq!(f.enters, vec![unhex(&v["enterThing"])]);
        assert_eq!(f.batch.as_ref(), Some(&batches[0]));

        let Ok(ClientMessage::Write { writes, .. }) = decode_client(unhex(&v["write"])) else {
            panic!("a write");
        };
        let [one] = <[_; 1]>::try_from(writes).expect("one write");
        let q = w
            .receive("alice", one.id, one.changes, None)
            .expect("valid")
            .expect("queued");
        w.apply(q, SEC);
        let f = w.flush(2, 2, 2000.0);
        assert_eq!(f.changes, vec![unhex(&v["changeThing"])]);
        assert!(f.corrections.is_empty());
        assert_eq!(f.batch.as_ref(), Some(&batches[1]));

        assert_eq!(
            spawn(&mut w, "bob", "item", json!({ "x": 4, "type": 9 })),
            3
        );
        call(
            &mut w,
            "alice",
            false,
            "give",
            json!({ "id": 2, "player": "bob" }),
            SEC,
        )
        .expect("given");
        assert_eq!(w.flush(3, 3, 3000.0).batch.as_ref(), Some(&batches[2]));
        call(&mut w, "bob", false, "delete", json!(2), SEC).expect("deleted");
        assert_eq!(w.flush(4, 4, 4000.0).batch.as_ref(), Some(&batches[3]));
        assert_eq!(w.base(4, 4000.0), unhex(&v["base"]));

        let woke = World::restore(
            vector_schema(),
            RoomSize::Small,
            unhex(&v["emptyBase"]),
            &batches,
            SEC,
            SEC,
        )
        .expect("valid room state");
        assert_eq!(woke.base(4, 4000.0), unhex(&v["base"]));
        let two = unhex(&v["twoOwners"]);
        let woke = World::restore(vector_schema(), RoomSize::Small, two.clone(), &[], SEC, SEC)
            .expect("valid room state");
        assert_eq!(woke.base(9, 9000.0), two);
        assert_eq!(
            v["twoOwnersDecoded"]["entities"][1],
            json!({ "id": 4, "kind": "item", "values": { "x": 1, "type": 2 } })
        );
        assert_eq!(
            (owner(&woke, 2), owner(&woke, 4), owner(&woke, 5)),
            (Some("alice"), None, Some("bob"))
        );
    }

    #[test]
    fn a_refused_write_draws_a_correction_to_the_room_values() {
        let v = vectors();
        let mut w = World::new(vector_schema(), RoomSize::Small);
        let id = spawn(&mut w, "alice", "thing", json!({ "x": 0.1 }));
        w.flush(1, 1, 0.0);
        // `alive` isn't writable, so the whole write is refused.
        write(
            &mut w,
            "alice",
            id,
            &[(0, Value::F32(5.0)), (2, Value::Bool(false))],
            SEC,
        );
        let f = w.flush(2, 2, 0.0);
        assert_eq!(
            f.corrections,
            vec![("alice".to_owned(), unhex(&v["correctThing"]))]
        );
        assert!(f.changes.is_empty());
        write(&mut w, "bob", id, &[(0, Value::F32(5.0))], SEC);
        assert!(w.flush(3, 3, 0.0).corrections.is_empty());
    }

    #[test]
    fn a_write_out_of_range_is_clamped_counted_and_corrected() {
        let mut k = kind("player", &[("hp", FieldType::U8), ("heat", FieldType::F32)]);
        k.fields[0].range = Some((0.0, 100.0));
        k.fields[1].range = Some((-1.0, 0.1));
        let mut w = World::new(schema(vec![k]), RoomSize::Small);
        let id = spawn(&mut w, "alice", "player", json!({}));
        w.flush(1, 1, 0.0);
        write(
            &mut w,
            "alice",
            id,
            &[(0, Value::Int(150)), (1, Value::F32(7.0))],
            SEC,
        );
        let f = w.flush(2, 2, 0.0);
        assert_eq!(w.take_clamps(), 1);
        let kind = &w.schema.kinds[0];
        let values = [Value::Int(100), Value::F32(0.1)];
        assert_eq!(
            f.changes,
            vec![protocol::change(OP_CHANGE, id, kind, &values, &[0, 1])]
        );
        assert_eq!(
            f.corrections,
            vec![(
                "alice".to_owned(),
                protocol::change(OP_CORRECT, id, kind, &values, &[0, 1])
            )]
        );
        write(&mut w, "alice", id, &[(1, Value::F32(f32::NAN))], SEC);
        w.flush(3, 3, 0.0);
        assert!(w.entities[&id].values[1].same(&Value::F32(-1.0)));
    }

    #[test]
    fn moves_faster_than_the_speed_limit_are_clamped_along_the_move_after_a_first_write() {
        let mut w = World::new(vector_schema(), RoomSize::Small);
        let id = spawn(&mut w, "alice", "thing", json!({}));
        let at = |w: &World| {
            (
                w.entities[&id].values[0].as_f64(),
                w.entities[&id].values[1].as_f64(),
            )
        };
        write(&mut w, "alice", id, &[(0, Value::F32(100.0))], SEC);
        assert_eq!(at(&w), (Some(100.0), Some(0.0)));
        w.flush(1, 1, 0.0);
        // 10 units a second for the second since the last applied position.
        write(&mut w, "alice", id, &[(0, Value::F32(200.0))], 2 * SEC);
        assert_eq!(at(&w), (Some(110.0), Some(0.0)));
        w.flush(2, 2, 0.0);
        // Never less than one tick's worth, 0.5 units at 20 Hz.
        write(
            &mut w,
            "alice",
            id,
            &[(0, Value::F32(110.0)), (1, Value::F32(10.0))],
            2 * SEC + Duration::from_millis(1),
        );
        assert_eq!(at(&w), (Some(110.0), Some(0.5)));
        assert_eq!(w.take_clamps(), 2);
        w.flush(3, 3, 0.0);
        // A change of owner lets the next position through.
        call(
            &mut w,
            "alice",
            false,
            "give",
            json!({ "id": id, "player": "bob" }),
            3 * SEC,
        )
        .expect("given");
        write(&mut w, "bob", id, &[(0, Value::F32(-500.0))], 3 * SEC);
        assert_eq!(at(&w), (Some(-500.0), Some(0.5)));
    }

    #[test]
    fn a_write_sent_before_the_update_that_moved_its_entity_is_stale() {
        let mut w = World::new(vector_schema(), RoomSize::Small);
        let id = spawn(&mut w, "alice", "thing", json!({}));
        let kind = w.schema.kinds[w.entities[&id].kind].clone();
        let x = |w: &World| w.entities[&id].values[0].as_f64();
        let send = |w: &mut World, x: f32, update: u64| {
            w.receive(
                "alice",
                id,
                changes(&[(0, Value::F32(x))], &kind),
                Some(update),
            )
            .expect("a valid write")
        };
        let give = |w: &mut World, to: &str, from: &str, now: Duration| {
            call(
                w,
                from,
                false,
                "give",
                json!({ "id": id, "player": to }),
                now,
            )
            .expect("given");
        };
        w.flush(1, 1, 0.0);
        let q = send(&mut w, 5.0, 1).expect("alice applied the enter");
        w.apply(q, SEC);
        assert_eq!(x(&w), Some(5.0));
        w.flush(2, 2, 0.0);

        // To bob and back between two updates: alice's client never saw it go, so nothing is stale.
        give(&mut w, "bob", "alice", SEC);
        give(&mut w, "alice", "bob", SEC);
        w.flush(3, 3, 0.0);
        let q = send(&mut w, 6.0, 2).expect("not stale");
        w.apply(q, SEC);
        assert_eq!(x(&w), Some(6.0));
        w.flush(4, 4, 0.0);

        // To bob in update 5 and back to alice in 6: a write alice sent having applied 4 lands
        // after both, and is refused with a correction to the room's value.
        give(&mut w, "bob", "alice", 2 * SEC);
        w.flush(5, 5, 0.0);
        give(&mut w, "alice", "bob", 2 * SEC);
        w.flush(6, 6, 0.0);
        assert!(send(&mut w, 900.0, 4).is_none());
        let f = w.flush(7, 7, 0.0);
        assert_eq!(x(&w), Some(6.0));
        assert_eq!(f.corrections.len(), 1);
        // Having applied 6, it's alice's again, and the baseline lets the position through.
        let q = send(&mut w, 900.0, 6).expect("current");
        w.apply(q, 3 * SEC);
        assert_eq!(x(&w), Some(900.0));

        // A write that passed on arrival is checked again when the tick applies it.
        let q = send(&mut w, 1.0, 7).expect("current on arrival");
        give(&mut w, "bob", "alice", 3 * SEC);
        w.flush(8, 8, 0.0);
        give(&mut w, "alice", "bob", 3 * SEC);
        w.flush(9, 9, 0.0);
        w.apply(q, 4 * SEC);
        assert_eq!(x(&w), Some(900.0));
    }

    #[test]
    fn sends_the_player_an_entity_left_its_owner_op_and_writable_fields_ahead_of_the_changes() {
        let mut k = kind("pen", &[("hp", FieldType::U8), ("heat", FieldType::F32)]);
        k.fields[0].range = Some((0.0, 100.0));
        let mut w = World::new(schema(vec![k]), RoomSize::Small);
        let id = spawn(&mut w, "alice", "pen", json!({}));
        w.flush(1, 1, 0.0);
        let kind = w.schema.kinds[0].clone();
        let give = |w: &mut World, to: &str, from: &str| {
            call(
                w,
                from,
                false,
                "give",
                json!({ "id": id, "player": to }),
                SEC,
            )
            .expect("given");
        };

        // The clamped hp goes in the update's changes, and heat, unchanged, after the owner op.
        write(&mut w, "alice", id, &[(0, Value::Int(150))], SEC);
        give(&mut w, "bob", "alice");
        let f = w.flush(2, 2, 0.0);
        let values = [Value::Int(100), Value::F32(0.0)];
        assert_eq!(
            f.released,
            vec![
                ("alice".to_owned(), protocol::owner(id, "bob")),
                (
                    "alice".to_owned(),
                    protocol::change(OP_CHANGE, id, &kind, &values, &[1])
                ),
            ]
        );
        assert!(f.corrections.is_empty());

        // To alice and back between two updates: bob's client never saw it go, and is corrected.
        write(&mut w, "bob", id, &[(0, Value::Int(150))], SEC);
        give(&mut w, "alice", "bob");
        give(&mut w, "bob", "alice");
        let f = w.flush(3, 3, 0.0);
        assert!(f.released.is_empty());
        assert_eq!(
            f.corrections,
            vec![(
                "bob".to_owned(),
                protocol::change(OP_CORRECT, id, &kind, &values, &[0])
            )]
        );

        call(&mut w, "bob", false, "release", json!(id), SEC).expect("released");
        let f = w.flush(4, 4, 0.0);
        assert_eq!(
            f.released,
            vec![
                ("bob".to_owned(), protocol::owner(id, "")),
                (
                    "bob".to_owned(),
                    protocol::change(OP_CHANGE, id, &kind, &values, &[0, 1])
                ),
            ]
        );
        call(&mut w, "alice", false, "own", json!(id), 2 * SEC).expect("owned");
        assert!(w.flush(5, 5, 0.0).released.is_empty());
    }

    #[test]
    fn writes_batched_into_one_tick_move_no_farther_than_one_write() {
        let mut w = World::new(vector_schema(), RoomSize::Small);
        let id = spawn(&mut w, "alice", "thing", json!({}));
        write(&mut w, "alice", id, &[(0, Value::F32(0.0))], SEC);
        w.flush(1, 1, 0.0);
        // Each write asks for 0.4 more, within one tick's 0.5 alone; together they get 0.5.
        let tick = SEC + Duration::from_millis(10);
        for step in 1..=100 {
            write(
                &mut w,
                "alice",
                id,
                &[(0, Value::F32(step as f32 * 0.4))],
                tick,
            );
        }
        assert!(w.entities[&id].values[0].same(&Value::F32(0.5)));
        w.flush(2, 2, 0.0);
        // The next tick measures from where this one ended.
        write(
            &mut w,
            "alice",
            id,
            &[(0, Value::F32(100.0))],
            tick + Duration::from_millis(50),
        );
        assert!(w.entities[&id].values[0].same(&Value::F32(1.0)));
    }

    #[test]
    fn spawns_follow_the_kind_and_the_room_size() {
        let mut own = kind("player", &[("x", FieldType::F32)]);
        own.spawn = Spawn::Own;
        own.on_leave = OnLeave::Delete;
        let mut flag = kind("flag", &[]);
        flag.spawn = Spawn::Leader;
        let mut rock = kind("rock", &[]);
        rock.spawn = Spawn::Room;
        let mut note = kind("note", &[("text", FieldType::String)]);
        note.bytes = 40;
        let mut w = World::new(
            schema(vec![own, flag, rock, note, kind("dust", &[])]),
            RoomSize::Small,
        );
        w.join("alice", Duration::ZERO);
        w.join("alice", Duration::ZERO);
        assert_eq!(w.entities.len(), 1);
        let refused = |w: &mut World, player, leader, args: Json| {
            call(w, player, leader, "spawn", args, Duration::ZERO).expect_err("refused")
        };
        assert!(refused(&mut w, "alice", false, json!({ "kind": "player" })).contains("player"));
        assert!(refused(&mut w, "alice", true, json!({ "kind": "rock" })).contains("rock"));
        assert!(refused(&mut w, "bob", false, json!({ "kind": "flag" })).contains("leader"));
        assert!(refused(&mut w, "alice", false, json!({ "kind": "ghost" })).contains("ghost"));
        assert!(
            refused(
                &mut w,
                "alice",
                false,
                json!({ "kind": "dust", "values": { "colour": 1 } })
            )
            .contains("colour")
        );
        assert!(
            refused(
                &mut w,
                "alice",
                false,
                json!({ "kind": "note", "values": { "text": "x".repeat(50) } })
            )
            .contains("40")
        );
        call(
            &mut w,
            "alice",
            true,
            "spawn",
            json!({ "kind": "flag" }),
            Duration::ZERO,
        )
        .expect("the leader spawns");
        while w.entities.len() < 256 {
            spawn(&mut w, "bob", "dust", json!({}));
        }
        assert!(refused(&mut w, "bob", false, json!({ "kind": "dust" })).contains("256 entities"));
    }

    #[test]
    fn a_kind_caps_its_entities_at_max_and_clamps_spawned_values() {
        let mut w = World::new(vector_schema(), RoomSize::Small);
        let item = |w: &World, id: u64| w.entities[&id].values[1].clone();
        let a = spawn(&mut w, "alice", "item", json!({ "type": 9 }));
        let b = spawn(&mut w, "bob", "item", json!({}));
        assert!(item(&w, a).same(&Value::Int(5)) && item(&w, b).same(&Value::Int(1)));
        spawn(&mut w, "bob", "item", json!({}));
        let refused = call(
            &mut w,
            "alice",
            false,
            "spawn",
            json!({ "kind": "item" }),
            Duration::ZERO,
        );
        assert!(refused.expect_err("over max").contains("3 item"));
    }

    #[test]
    fn an_entity_spawned_and_deleted_in_one_tick_sends_nothing_and_frees_its_place() {
        let mut w = World::new(vector_schema(), RoomSize::Small);
        let ids: Vec<u64> = (0..3)
            .map(|_| spawn(&mut w, "alice", "item", json!({})))
            .collect();
        call(&mut w, "alice", false, "delete", json!(ids[1]), SEC).expect("deleted");
        let f = w.flush(1, 1, 0.0);
        assert_eq!((f.enters.len(), f.leaves.len()), (2, 0));
        spawn(&mut w, "bob", "item", json!({}));
        call(
            &mut w,
            "alice",
            false,
            "give",
            json!({ "id": ids[0], "player": "bob" }),
            SEC,
        )
        .expect("given");
        call(&mut w, "bob", false, "delete", json!(ids[0]), SEC).expect("deleted");
        let f = w.flush(2, 2, 0.0);
        assert_eq!((f.enters.len(), f.owners.len(), f.leaves.len()), (1, 0, 1));
    }

    #[test]
    fn writes_past_the_kind_bytes_or_the_room_state_are_refused() {
        let mut note = kind("note", &[("text", FieldType::String)]);
        note.bytes = 40;
        let mut w = World::new(
            schema(vec![note, kind("blob", &[("text", FieldType::String)])]),
            RoomSize::Small,
        );
        let id = spawn(&mut w, "alice", "note", json!({ "text": "hi" }));
        w.flush(1, 1, 0.0);
        write(
            &mut w,
            "alice",
            id,
            &[(0, Value::String("x".repeat(50)))],
            SEC,
        );
        let f = w.flush(2, 2, 0.0);
        assert!(f.changes.is_empty());
        assert_eq!(f.corrections.len(), 1);
        let big = json!({ "text": "x".repeat(16_000) });
        for _ in 0..16 {
            spawn(&mut w, "alice", "blob", big.clone());
        }
        let over = call(
            &mut w,
            "alice",
            false,
            "spawn",
            json!({ "kind": "blob", "values": big }),
            Duration::ZERO,
        );
        assert!(
            over.expect_err("over the room state")
                .contains("room state")
        );
    }

    #[test]
    fn ownership_follows_the_kind_mode() {
        let mut free = kind("item", &[]);
        free.mode = Mode::Free;
        let mut rock = kind("rock", &[]);
        rock.mode = Mode::Unowned;
        let mut w = World::new(schema(vec![kind("flag", &[]), free, rock]), RoomSize::Small);
        let t = |ms| Duration::from_millis(ms);
        let flag = spawn(&mut w, "alice", "flag", json!({}));
        assert!(call(&mut w, "bob", false, "own", json!(flag), t(0)).is_err());
        assert!(
            call(
                &mut w,
                "alice",
                false,
                "give",
                json!({ "id": flag, "player": "dave" }),
                t(0)
            )
            .expect_err("dave")
            .contains("dave")
        );
        call(
            &mut w,
            "alice",
            false,
            "give",
            json!({ "id": flag, "player": "bob" }),
            t(0),
        )
        .expect("given");
        assert!(call(&mut w, "alice", false, "release", json!(flag), t(0)).is_err());
        call(&mut w, "bob", false, "release", json!(flag), t(0)).expect("released");
        assert_eq!(owner(&w, flag), None);
        call(&mut w, "alice", false, "own", json!(flag), t(0)).expect("the room's, so granted");
        assert_eq!(owner(&w, flag), Some("alice"));

        let item = spawn(&mut w, "alice", "item", json!({}));
        assert!(
            call(&mut w, "bob", false, "own", json!(item), t(100))
                .expect_err("held")
                .contains("250 ms")
        );
        call(&mut w, "bob", false, "own", json!(item), t(300)).expect("granted after the hold");
        assert!(call(&mut w, "alice", false, "own", json!(item), t(500)).is_err());
        call(&mut w, "alice", false, "own", json!(item), t(560)).expect("granted after the hold");

        let rock = spawn(&mut w, "alice", "rock", json!({}));
        assert_eq!(owner(&w, rock), None);
        assert!(call(&mut w, "alice", false, "own", json!(rock), t(1000)).is_err());
        assert!(call(&mut w, "alice", false, "delete", json!(rock), t(1000)).is_err());
        assert!(call(&mut w, "bob", false, "delete", json!(item), t(1000)).is_err());
        call(&mut w, "alice", false, "delete", json!(item), t(1000)).expect("deleted by its owner");
        assert!(!w.contains(item));
    }

    #[test]
    fn a_leaving_owner_entities_go_as_on_leave_says() {
        let mut own = kind("player", &[]);
        own.spawn = Spawn::Own;
        own.on_leave = OnLeave::Delete;
        let mut flag = kind("flag", &[]);
        flag.on_leave = OnLeave::Leader;
        let mut w = World::new(schema(vec![own, flag, kind("item", &[])]), RoomSize::Small);
        w.join("alice", Duration::ZERO);
        let flag = spawn(&mut w, "alice", "flag", json!({}));
        let item = spawn(&mut w, "alice", "item", json!({}));
        let lone = spawn(&mut w, "bob", "flag", json!({}));
        w.leave("alice", Some("bob"), SEC);
        w.leave("bob", Some("bob"), SEC);
        assert_eq!(w.entities.len(), 3);
        assert_eq!(
            (owner(&w, flag), owner(&w, item), owner(&w, lone)),
            (None, None, None)
        );
        let mut w2 = World::new(w.schema.clone(), RoomSize::Small);
        w2.join("alice", Duration::ZERO);
        let flag = spawn(&mut w2, "alice", "flag", json!({}));
        w2.leave("alice", Some("bob"), SEC);
        assert_eq!(owner(&w2, flag), Some("bob"));
    }

    #[test]
    fn an_owner_who_doesnt_come_back_after_a_wake_counts_as_having_left() {
        let v = vectors();
        let two = unhex(&v["twoOwners"]);
        let grace = Duration::from_secs(10);
        let mut w = World::restore(vector_schema(), RoomSize::Small, two, &[], SEC, SEC + grace)
            .expect("valid room state");
        assert_eq!(w.deadline(), Some(SEC + grace));
        w.join("alice", 2 * SEC);
        assert!(
            w.due_absent(SEC + grace - Duration::from_millis(1))
                .is_empty()
        );
        assert_eq!(w.due_absent(SEC + grace), vec!["bob".to_owned()]);
        assert_eq!(w.deadline(), None);
        w.leave("bob", None, SEC + grace);
        assert_eq!((owner(&w, 2), owner(&w, 5)), (Some("alice"), None));
    }

    #[test]
    fn malformed_room_state_is_refused() {
        let v = vectors();
        let mut base = unhex(&v["base"]).to_vec();
        base.truncate(base.len() - 2);
        assert!(
            World::restore(vector_schema(), RoomSize::Small, base.into(), &[], SEC, SEC).is_err()
        );
        let batch = Bytes::from_static(&[0; 8]);
        assert!(
            World::restore(
                vector_schema(),
                RoomSize::Small,
                Bytes::new(),
                &[batch],
                SEC,
                SEC
            )
            .is_err()
        );
    }
}
