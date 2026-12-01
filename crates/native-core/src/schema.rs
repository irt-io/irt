//! Native room types as the build manifest declares them, and the field codec of
//! `packages/protocol/src/entity.ts`.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use irt_room_link::{Reader, RoomSize, Writer};
use serde::Deserialize;
use serde_json::value::RawValue;

use crate::protocol::{EMPTY_SCHEMA_HASH, Malformed, fnv1a, legacy_fnv1a};

/// The largest `bytes` field, so a whole field fits in one message.
pub const MAX_BYTES_FIELD: usize = 48 * 1024;
/// The largest `string` field, in UTF-8 bytes.
pub const MAX_STRING_FIELD: usize = 16 * 1024;
/// The largest `json` field, as UTF-8.
pub const MAX_JSON_FIELD: usize = 16 * 1024;
/// The largest entity, encoded with every field, so it enters a view within one part.
pub const MAX_ENTITY: usize = 60 * 1024 - 64;
/// The most entities of a kind `max` allows.
pub const MAX_KIND_ENTITIES: usize = 4096;
pub const MAX_TICK_RATE: u16 = 60;
/// The tick rate of a room type without a manifest, as the SDK's default.
pub const DEFAULT_TICK_RATE: u16 = 20;
/// The build manifest a native type is declared in.
pub const MANIFEST: &str = "irt-build.json";
const PRESENCE: &str = "irt_presence";
const PRESENCE_FIELDS: [(&str, FieldType, bool); 4] = [
    ("player", FieldType::String, false),
    ("name", FieldType::String, false),
    ("status", FieldType::Json, true),
    ("connected", FieldType::Bool, false),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldType {
    Bool,
    U8,
    U16,
    U32,
    I8,
    I16,
    I32,
    F32,
    F64,
    Angle,
    Quat,
    String,
    Bytes,
    Json,
}

impl FieldType {
    pub fn parse(s: &str) -> Option<FieldType> {
        Some(match s {
            "bool" => FieldType::Bool,
            "u8" => FieldType::U8,
            "u16" => FieldType::U16,
            "u32" => FieldType::U32,
            "i8" => FieldType::I8,
            "i16" => FieldType::I16,
            "i32" => FieldType::I32,
            "f32" => FieldType::F32,
            "f64" => FieldType::F64,
            "angle" => FieldType::Angle,
            "quat" => FieldType::Quat,
            "string" => FieldType::String,
            "bytes" => FieldType::Bytes,
            "json" => FieldType::Json,
            _ => return None,
        })
    }

    pub fn name(self) -> &'static str {
        match self {
            FieldType::Bool => "bool",
            FieldType::U8 => "u8",
            FieldType::U16 => "u16",
            FieldType::U32 => "u32",
            FieldType::I8 => "i8",
            FieldType::I16 => "i16",
            FieldType::I32 => "i32",
            FieldType::F32 => "f32",
            FieldType::F64 => "f64",
            FieldType::Angle => "angle",
            FieldType::Quat => "quat",
            FieldType::String => "string",
            FieldType::Bytes => "bytes",
            FieldType::Json => "json",
        }
    }

    fn int_range(self) -> Option<(i64, i64)> {
        Some(match self {
            FieldType::U8 => (0, 0xff),
            FieldType::U16 => (0, 0xffff),
            FieldType::U32 => (0, 0xffff_ffff),
            FieldType::I8 => (-0x80, 0x7f),
            FieldType::I16 => (-0x8000, 0x7fff),
            FieldType::I32 => (-0x8000_0000, 0x7fff_ffff),
            _ => return None,
        })
    }

    pub fn numeric(self) -> bool {
        self.int_range().is_some()
            || matches!(self, FieldType::F32 | FieldType::F64 | FieldType::Angle)
    }

    pub fn default_value(self) -> Value {
        match self {
            FieldType::Bool => Value::Bool(false),
            FieldType::F32 | FieldType::Angle => Value::F32(0.0),
            FieldType::F64 => Value::F64(0.0),
            FieldType::Quat => Value::Quat([0.0, 0.0, 0.0, 1.0]),
            FieldType::String => Value::String(String::new()),
            FieldType::Bytes => Value::Bytes(Bytes::new()),
            FieldType::Json => Value::Json("null".to_owned()),
            _ => Value::Int(0),
        }
    }

    /// Reads a value as `readValue` does. A `json` field must hold JSON.
    pub fn read(self, r: &mut Reader) -> Result<Value, Malformed> {
        Ok(match self {
            FieldType::Bool => Value::Bool(r.u8()? != 0),
            FieldType::U8 => Value::Int(i64::from(r.u8()?)),
            FieldType::U16 => Value::Int(i64::from(r.u16()?)),
            FieldType::U32 => Value::Int(i64::from(r.u32()?)),
            FieldType::I8 => Value::Int(i64::from(r.u8()? as i8)),
            FieldType::I16 => Value::Int(i64::from(r.u16()? as i16)),
            FieldType::I32 => Value::Int(i64::from(r.i32()?)),
            FieldType::F32 | FieldType::Angle => Value::F32(f32::from_bits(r.u32()?)),
            FieldType::F64 => {
                let lo = u64::from(r.u32()?);
                let hi = u64::from(r.u32()?);
                Value::F64(f64::from_bits(lo | hi << 32))
            }
            FieldType::Quat => {
                let mut q = [0.0; 4];
                for c in &mut q {
                    *c = f32::from_bits(r.u32()?);
                }
                Value::Quat(q)
            }
            FieldType::String => Value::String(r.string("string field")?),
            FieldType::Bytes => Value::Bytes(r.bytes()?),
            FieldType::Json => {
                let text = r.string("json field")?;
                if serde_json::from_str::<&RawValue>(&text).is_err() {
                    return Err(Malformed("invalid JSON field"));
                }
                Value::Json(text)
            }
        })
    }

    /// A value from a spawn's JSON values, coerced as `coerce` does. JSON has no bytes, so a
    /// `bytes` field can't be set.
    pub fn from_json(self, v: &serde_json::Value) -> Result<Value, String> {
        use serde_json::Value as J;
        let value = match (self, v) {
            (FieldType::Bool, J::Bool(b)) => Value::Bool(*b),
            (FieldType::F32 | FieldType::Angle, J::Number(n)) => {
                Value::F32(n.as_f64().unwrap_or(0.0) as f32)
            }
            (FieldType::F64, J::Number(n)) => Value::F64(n.as_f64().unwrap_or(0.0)),
            (FieldType::Quat, J::Object(o)) => {
                let c = |k: &str| o.get(k).and_then(J::as_f64).unwrap_or(f64::NAN);
                unit_quat([c("x"), c("y"), c("z"), c("w")])
                    .map(Value::Quat)
                    .ok_or("must be a quaternion of finite x, y, z and w, not of length 0")?
            }
            (FieldType::String, J::String(s)) => Value::String(s.clone()),
            (FieldType::Bytes, _) => {
                return Err("is a bytes field, which a spawn can't set".to_owned());
            }
            (FieldType::Json, v) => Value::Json(v.to_string()),
            (t, J::Number(n)) if t.int_range().is_some() => {
                let (min, max) = t.int_range().expect("an integer type");
                match n.as_i64() {
                    Some(i) if (min..=max).contains(&i) => Value::Int(i),
                    _ => return Err(format!("must be an integer from {min} to {max}")),
                }
            }
            (t, _) => return Err(format!("must be a value of type {}", t.name())),
        };
        if value.too_large() {
            return Err("is over the limit for its type".to_owned());
        }
        Ok(value)
    }
}

/// A quat as `coerce` makes it: finite, not of length 0, and scaled to length 1 unless it's
/// that already to f32 precision, so a value read back keeps its bits.
fn unit_quat(q: [f64; 4]) -> Option<[f32; 4]> {
    if !q.iter().all(|c| c.is_finite()) {
        return None;
    }
    let length = q.iter().map(|c| c * c).sum::<f64>().sqrt();
    if length == 0.0 {
        return None;
    }
    let s = if (length - 1.0).abs() < 1e-6 {
        1.0
    } else {
        1.0 / length
    };
    Some(q.map(|c| (c * s) as f32))
}

/// A field's value. Integers of every width are an `Int` within their type's range; `json` is
/// the JSON text.
#[derive(Debug, Clone)]
pub enum Value {
    Bool(bool),
    Int(i64),
    F32(f32),
    F64(f64),
    /// x, y, z and w.
    Quat([f32; 4]),
    String(String),
    Bytes(Bytes),
    Json(String),
}

impl Value {
    pub fn write(&self, ty: FieldType, w: &mut Writer<'_>) {
        match (ty, self) {
            (_, Value::Bool(b)) => {
                w.u8(u8::from(*b));
            }
            (FieldType::U8 | FieldType::I8, Value::Int(i)) => {
                w.u8(*i as u8);
            }
            (FieldType::U16 | FieldType::I16, Value::Int(i)) => {
                w.u16(*i as u16);
            }
            (_, Value::Int(i)) => {
                w.u32(*i as u32);
            }
            (_, Value::F32(f)) => {
                w.u32(f.to_bits());
            }
            (_, Value::F64(f)) => {
                w.raw(&f.to_le_bytes());
            }
            (_, Value::Quat(q)) => {
                for c in q {
                    w.u32(c.to_bits());
                }
            }
            (_, Value::String(s) | Value::Json(s)) => {
                w.string(s);
            }
            (_, Value::Bytes(b)) => {
                w.bytes(b);
            }
        }
    }

    /// Whether two values are the same, as a client compares them: floats by their bits.
    pub fn same(&self, other: &Value) -> bool {
        match (self, other) {
            (Value::F32(a), Value::F32(b)) => a.to_bits() == b.to_bits(),
            (Value::F64(a), Value::F64(b)) => a.to_bits() == b.to_bits(),
            (Value::Quat(a), Value::Quat(b)) => a.map(f32::to_bits) == b.map(f32::to_bits),
            (Value::Bool(a), Value::Bool(b)) => a == b,
            (Value::Int(a), Value::Int(b)) => a == b,
            (Value::String(a), Value::String(b)) | (Value::Json(a), Value::Json(b)) => a == b,
            (Value::Bytes(a), Value::Bytes(b)) => a == b,
            _ => false,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Value::Int(i) => Some(*i as f64),
            Value::F32(f) => Some(f64::from(*f)),
            Value::F64(f) => Some(*f),
            _ => None,
        }
    }

    /// A number of the type, rounded as the client's copy would hold it.
    pub fn number(ty: FieldType, v: f64) -> Value {
        match ty {
            FieldType::F32 | FieldType::Angle => Value::F32(v as f32),
            FieldType::F64 => Value::F64(v),
            t => {
                let (min, max) = t.int_range().expect("a numeric field type");
                Value::Int((v.round() as i64).clamp(min, max))
            }
        }
    }

    /// Over the limit `coerce` sets for its type.
    pub fn too_large(&self) -> bool {
        match self {
            Value::String(s) => s.len() > MAX_STRING_FIELD,
            Value::Json(s) => s.len() > MAX_JSON_FIELD,
            Value::Bytes(b) => b.len() > MAX_BYTES_FIELD,
            _ => false,
        }
    }

    /// Its share of `encodedSize`.
    pub fn encoded_size(&self) -> usize {
        match self {
            Value::Bool(_) => 1,
            Value::F32(_) => 4,
            Value::F64(_) => 8,
            Value::Quat(_) => 16,
            Value::Int(_) => 4,
            Value::String(s) | Value::Json(s) => 3 + s.len(),
            Value::Bytes(b) => 3 + b.len(),
        }
    }
}

/// The encoded size of an entity's fields, as `encodedSize` counts it.
pub fn encoded_size(kind: &Kind, values: &[Value]) -> usize {
    kind.fields
        .iter()
        .zip(values)
        .map(|(f, v)| match f.ty {
            FieldType::Bool | FieldType::U8 | FieldType::I8 => 1,
            FieldType::U16 | FieldType::I16 => 2,
            _ => v.encoded_size(),
        })
        .sum()
}

#[derive(Debug, Clone, PartialEq)]
pub struct Field {
    pub name: String,
    pub ty: FieldType,
    pub writable: bool,
    /// `[min, max]` from the kind's `limits`.
    pub range: Option<(f64, f64)>,
    /// A json field's initial value, as JSON text.
    pub initial: Option<String>,
    /// A string field's most characters from `string(max)`, counted as UTF-16 code units, as
    /// JavaScript's `length` counts them.
    pub max: Option<usize>,
}

impl Field {
    /// The value a new entity holds before the field is set.
    pub fn default_value(&self) -> Value {
        match &self.initial {
            Some(text) => Value::Json(text.clone()),
            None => self.ty.default_value(),
        }
    }

    /// A value an owner wrote, as `coerce` would hold it, or None when `coerce` would refuse it.
    pub fn accept(&self, v: &Value) -> Option<Value> {
        match v {
            _ if v.too_large() || self.too_long(v) => None,
            Value::Quat(q) => unit_quat(q.map(f64::from)).map(Value::Quat),
            _ => Some(v.clone()),
        }
    }

    /// A value from a spawn's JSON values, coerced as `coerce` does.
    pub fn from_json(&self, v: &serde_json::Value) -> Result<Value, String> {
        let value = self.ty.from_json(v)?;
        if self.too_long(&value) {
            let max = self.max.unwrap_or_default();
            return Err(format!("is over its limit of {max} characters"));
        }
        Ok(value)
    }

    fn too_long(&self, v: &Value) -> bool {
        match (self.max, v) {
            (Some(max), Value::String(s)) => s.encode_utf16().count() > max,
            _ => false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Spawn {
    /// One entity per player, created when their presence starts.
    Own,
    Anyone,
    Leader,
    Room,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Fixed,
    Free,
    Unowned,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OnLeave {
    Room,
    Leader,
    Delete,
}

/// An entity kind of a native room, with its rules.
#[derive(Debug, Clone, PartialEq)]
pub struct Kind {
    pub name: String,
    pub fields: Vec<Field>,
    pub spawn: Spawn,
    pub max: Option<usize>,
    pub mode: Mode,
    pub on_leave: OnLeave,
    /// Indexes of the 2 or 3 position fields, empty for none.
    pub position: Vec<usize>,
    /// Units a second over the position.
    pub speed: Option<f64>,
    /// The most bytes an entity may encode to.
    pub bytes: usize,
}

impl Kind {
    pub fn defaults(&self) -> Vec<Value> {
        self.fields.iter().map(Field::default_value).collect()
    }
}

/// A native room type: its entity kinds, which may be none, tick rate and size.
#[derive(Debug, PartialEq)]
pub struct Schema {
    /// The hash its manifest declares, which clients send: 64 bits, or the 32-bit legacy hash in
    /// a build made before the 64-bit one.
    pub hash: u64,
    /// The entity kinds, in order: kind index 2 is the first.
    pub kinds: Vec<Kind>,
    pub tick_rate: u16,
    pub size: Option<RoomSize>,
    /// The type's lobby settings, when its rooms are lobbies.
    pub lobby: Option<Lobby>,
}

/// When a lobby's countdown starts, besides at least `min_players` people and bots.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Start {
    /// The leader calls `start`.
    Leader,
    /// Every person is ready.
    AllReady,
    /// The lobby reaches `max_players`.
    Full,
}

/// How many seats a lobby's bots fill: up to `min_players` or `max_players`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UpTo {
    Min,
    Max,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LobbyBots {
    /// From the first person joining until bots are added.
    pub wait: Duration,
    pub up_to: UpTo,
}

/// A native type's lobby settings, as the manifest declares them. The native room host reads
/// what it runs the lobby by; the target, `to`, is the router's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lobby {
    pub min_players: usize,
    pub max_players: usize,
    pub start: Start,
    pub countdown: Duration,
    pub stay: bool,
    pub bots: Option<LobbyBots>,
}

/// The longest lobby countdown, in seconds.
pub const MAX_COUNTDOWN: u64 = 60;

/// Kind indexes of a schema: shared state, private state, the entity kinds, then presence.
pub const FIRST_KIND: u64 = 2;

impl Schema {
    pub fn presence_kind(&self) -> u64 {
        FIRST_KIND + self.kinds.len() as u64
    }

    pub fn kind_named(&self, name: &str) -> Option<usize> {
        self.kinds.iter().position(|k| k.name == name)
    }
}

/// The native room types of a build, from its manifest. The default makes every room a native
/// room with the empty schema.
#[derive(Debug)]
pub struct Types {
    /// A type the manifest declares wrongly maps to why.
    types: HashMap<String, Result<Arc<Schema>, String>>,
    /// No manifest: every room has the empty schema.
    schemaless: bool,
    /// Why the manifest couldn't be read at all, which every room fails with.
    unreadable: Option<String>,
}

impl Default for Types {
    fn default() -> Types {
        Types::schemaless()
    }
}

impl Schema {
    /// `defineSchema({})`: no entity kinds, at the default tick rate.
    pub fn empty() -> Schema {
        Schema {
            hash: EMPTY_SCHEMA_HASH,
            kinds: Vec::new(),
            tick_rate: DEFAULT_TICK_RATE,
            size: None,
            lobby: None,
        }
    }
}

impl Types {
    /// Every type the empty schema's, for a build directory without a manifest.
    pub fn schemaless() -> Types {
        Types {
            types: HashMap::new(),
            schemaless: true,
            unreadable: None,
        }
    }

    /// Types for a manifest that couldn't be read: every room fails with `reason`, and the room
    /// host keeps serving its parent.
    pub fn unreadable(reason: String) -> Types {
        Types {
            types: HashMap::new(),
            schemaless: false,
            unreadable: Some(reason),
        }
    }

    /// Reads a manifest. Each type is read on its own, so a native type the room host can't
    /// serve fails only its own rooms.
    pub fn parse(manifest: &[u8]) -> Result<Types, String> {
        let m: Manifest =
            serde_json::from_slice(manifest).map_err(|e| format!("parsing {MANIFEST}: {e}"))?;
        let types = m
            .types
            .into_iter()
            .filter_map(|(name, t)| {
                let t = match t.get("native")? {
                    serde_json::Value::Bool(true) => serde_json::from_value::<TypeManifest>(t)
                        .map_err(|e| e.to_string())
                        .and_then(|t| native(&t))
                        .map(Arc::new),
                    other => Err(format!("native is {other}; it must be true")),
                };
                let t = t.map_err(|e| format!("room type {name}: {e}"));
                Some((name, t))
            })
            .collect();
        Ok(Types {
            types,
            schemaless: false,
            unreadable: None,
        })
    }

    /// The first type, by name, that the room host can't serve.
    pub fn check(&self) -> Result<(), String> {
        if let Some(reason) = &self.unreadable {
            return Err(reason.clone());
        }
        let mut names: Vec<&String> = self.types.keys().collect();
        names.sort();
        names
            .into_iter()
            .try_for_each(|name| self.types[name].as_ref().map(|_| ()).map_err(Clone::clone))
    }

    /// The type named `name`, or why a room of it can't start.
    pub fn get(&self, name: &str) -> Result<Arc<Schema>, String> {
        if let Some(reason) = &self.unreadable {
            return Err(reason.clone());
        }
        if self.schemaless {
            return Ok(Arc::new(Schema::empty()));
        }
        match self.types.get(name) {
            Some(t) => t.clone(),
            None => Err(format!("the build has no native room type {name}")),
        }
    }
}

#[derive(Deserialize)]
struct Manifest {
    #[serde(default)]
    types: HashMap<String, serde_json::Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TypeManifest {
    schema_hash: Option<String>,
    schema: Option<Vec<KindManifest>>,
    tick_rate: Option<u16>,
    size: Option<RoomSize>,
    lobby: Option<LobbyManifest>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LobbyManifest {
    min_players: u64,
    max_players: u64,
    start: Start,
    countdown: u64,
    #[serde(default)]
    stay: bool,
    bots: Option<BotsManifest>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BotsManifest {
    wait: u64,
    up_to: UpTo,
}

impl LobbyManifest {
    fn read(&self, size: RoomSize) -> Result<Lobby, String> {
        let limit = crate::world::SizeLimits::of(size).connections as u64;
        if !(1..=limit).contains(&self.max_players) {
            return Err(format!("lobby maxPlayers must be 1 to {limit}"));
        }
        if !(1..=self.max_players).contains(&self.min_players) {
            return Err("lobby minPlayers must be 1 to its maxPlayers".to_owned());
        }
        if self.countdown > MAX_COUNTDOWN {
            return Err(format!(
                "lobby countdown must be 0 to {MAX_COUNTDOWN} seconds"
            ));
        }
        Ok(Lobby {
            // Both are at most a connection limit.
            min_players: self.min_players as usize,
            max_players: self.max_players as usize,
            start: self.start,
            countdown: Duration::from_secs(self.countdown),
            stay: self.stay,
            bots: self.bots.as_ref().map(|b| LobbyBots {
                wait: Duration::from_secs(b.wait),
                up_to: b.up_to,
            }),
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KindManifest {
    name: String,
    fields: Vec<FieldManifest>,
    #[serde(default)]
    hidden: bool,
    rules: Option<RulesManifest>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FieldManifest {
    name: String,
    #[serde(rename = "type")]
    ty: String,
    #[serde(default)]
    writable: bool,
    #[serde(default)]
    owner_only: bool,
    initial: Option<String>,
    max: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RulesManifest {
    spawn: Option<String>,
    max: Option<u64>,
    ownership: Option<OwnershipManifest>,
    position: Option<Vec<String>>,
    limits: Option<LimitsManifest>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LimitsManifest {
    speed: Option<f64>,
    bytes: Option<u64>,
    #[serde(default)]
    ranges: HashMap<String, (f64, f64)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OwnershipManifest {
    mode: Option<String>,
    on_leave: Option<String>,
}

fn native(t: &TypeManifest) -> Result<Schema, String> {
    let manifest = t.schema.as_ref().ok_or("a native type needs a schema")?;
    let tick_rate = t.tick_rate.ok_or("a native type needs a tickRate")?;
    if !(1..=MAX_TICK_RATE).contains(&tick_rate) {
        return Err(format!("tickRate is {tick_rate}; it must be 1 to 60"));
    }
    let n = manifest.len();
    if n < 3 {
        return Err("the schema needs state, private and presence kinds".to_owned());
    }
    let (state, private, presence) = (&manifest[0], &manifest[1], &manifest[n - 1]);
    if !state.fields.is_empty() || !private.fields.is_empty() {
        return Err("a native type's state and private kinds have no fields".to_owned());
    }
    let presence_ok = presence.name == PRESENCE
        && presence.fields.len() == PRESENCE_FIELDS.len()
        && presence
            .fields
            .iter()
            .zip(PRESENCE_FIELDS)
            .all(|(f, (name, ty, w))| {
                f.name == name
                    && FieldType::parse(&f.ty) == Some(ty)
                    && f.writable == w
                    && f.initial.is_none()
            });
    if !presence_ok {
        return Err(format!("the schema's last kind must be {PRESENCE}"));
    }
    let mut describe = Vec::with_capacity(n);
    let mut kinds = Vec::with_capacity(n - 3);
    for (i, k) in manifest.iter().enumerate() {
        let fields = k
            .fields
            .iter()
            .map(|f| {
                let marks = format!(
                    "{}{}",
                    if f.writable { "!" } else { "" },
                    if f.owner_only { "^" } else { "" }
                );
                let initial = f
                    .initial
                    .as_deref()
                    .map_or(String::new(), |t| format!("={t}"));
                let max = f.max.map_or(String::new(), |m| format!("({m})"));
                format!("{}:{}{max}{marks}{initial}", f.name, f.ty)
            })
            .collect::<Vec<_>>()
            .join(",");
        let hidden = if k.hidden { "?" } else { "" };
        describe.push(format!("{}{hidden}{{{fields}}}", k.name));
        if (2..n - 1).contains(&i) {
            kinds.push(kind(k).map_err(|e| format!("kind {}: {e}", k.name))?);
        } else if k.rules.is_some() {
            return Err(format!("{} can't have rules", k.name));
        }
    }
    let described = describe.join(";");
    let hash = fnv1a(described.as_bytes());
    let legacy = u64::from(legacy_fnv1a(described.as_bytes()));
    let declared = t
        .schema_hash
        .as_deref()
        .and_then(|h| h.strip_prefix("0x"))
        .and_then(|h| u64::from_str_radix(h, 16).ok())
        .filter(|&d| d == hash || d == legacy);
    let Some(hash) = declared else {
        return Err(format!(
            "schemaHash {:?} isn't the schema's hash 0x{hash:016x}",
            t.schema_hash
        ));
    };
    let lobby = t
        .lobby
        .as_ref()
        .map(|l| l.read(t.size.unwrap_or(RoomSize::Standard)))
        .transpose()?;
    Ok(Schema {
        hash,
        kinds,
        tick_rate,
        size: t.size,
        lobby,
    })
}

fn kind(k: &KindManifest) -> Result<Kind, String> {
    if k.hidden {
        return Err("a native type has no hidden kinds".to_owned());
    }
    let mut fields = Vec::with_capacity(k.fields.len());
    for f in &k.fields {
        let ty = FieldType::parse(&f.ty).ok_or_else(|| format!("unknown field type {}", f.ty))?;
        if f.owner_only {
            return Err("a native type has no owner-only fields".to_owned());
        }
        if let Some(text) = &f.initial
            && (ty != FieldType::Json
                || text.len() > MAX_JSON_FIELD
                || serde_json::from_str::<&RawValue>(text).is_err())
        {
            return Err(format!(
                "{}'s initial value must be JSON of at most {MAX_JSON_FIELD} bytes, on a json field",
                f.name
            ));
        }
        if let Some(max) = f.max
            && (ty != FieldType::String || !(1..=MAX_STRING_FIELD).contains(&max))
        {
            return Err(format!(
                "{}'s max must be 1 to {MAX_STRING_FIELD}, on a string field, not {max}",
                f.name
            ));
        }
        fields.push(Field {
            name: f.name.clone(),
            ty,
            writable: f.writable,
            range: None,
            initial: f.initial.clone(),
            max: f.max,
        });
    }
    let index = |fields: &[Field], name: &str| {
        fields
            .iter()
            .position(|f| f.name == name)
            .ok_or_else(|| format!("no field {name}"))
    };
    let rules = k.rules.as_ref();
    let spawn = match rules.and_then(|r| r.spawn.as_deref()) {
        None | Some("room") => Spawn::Room,
        Some("self") => Spawn::Own,
        Some("anyone") => Spawn::Anyone,
        Some("leader") => Spawn::Leader,
        Some(s) => return Err(format!("unknown spawn {s:?}")),
    };
    let max = match rules.and_then(|r| r.max) {
        None => None,
        Some(_) if !matches!(spawn, Spawn::Anyone | Spawn::Leader) => {
            return Err("max is only for spawn anyone or leader".to_owned());
        }
        Some(m) if m == 0 || m > MAX_KIND_ENTITIES as u64 => {
            return Err(format!("max is {m}; it must be 1 to {MAX_KIND_ENTITIES}"));
        }
        Some(m) => Some(m as usize),
    };
    let ownership = rules.and_then(|r| r.ownership.as_ref());
    let mode = match ownership.and_then(|o| o.mode.as_deref()) {
        None | Some("fixed") => Mode::Fixed,
        Some("free") => Mode::Free,
        Some("unowned") => Mode::Unowned,
        Some(m) => return Err(format!("unknown ownership mode {m:?}")),
    };
    let on_leave = match ownership.and_then(|o| o.on_leave.as_deref()) {
        None | Some("room") => OnLeave::Room,
        Some("leader") => OnLeave::Leader,
        Some("delete") => OnLeave::Delete,
        Some(l) => return Err(format!("unknown onLeave {l:?}")),
    };
    if spawn == Spawn::Own && (on_leave != OnLeave::Delete || mode == Mode::Unowned) {
        return Err("a spawn self kind must be owned and use onLeave delete".to_owned());
    }
    let mut position = Vec::new();
    if let Some(names) = rules.and_then(|r| r.position.as_ref()) {
        if !(2..=3).contains(&names.len()) {
            return Err("position names 2 or 3 fields".to_owned());
        }
        for name in names {
            let i = index(&fields, name)?;
            let ty = fields[i].ty;
            if !ty.numeric() || ty == FieldType::Angle || position.contains(&i) {
                return Err(format!(
                    "position field {name} must be a numeric coordinate and listed once"
                ));
            }
            position.push(i);
        }
    }
    let limits = rules.and_then(|r| r.limits.as_ref());
    for (name, &(min, max)) in limits.iter().flat_map(|l| &l.ranges) {
        let i = index(&fields, name)?;
        if !(min.is_finite() && max.is_finite() && min <= max && fields[i].ty.numeric()) {
            return Err(format!(
                "limits.ranges.{name} must be [min, max] of a numeric field"
            ));
        }
        fields[i].range = Some((min, max));
    }
    let speed = limits.and_then(|l| l.speed);
    if speed.is_some_and(|s| !(s.is_finite() && s > 0.0) || position.is_empty()) {
        return Err("limits.speed must be a positive number, with a position".to_owned());
    }
    let bytes = match limits.and_then(|l| l.bytes) {
        None => MAX_ENTITY,
        Some(b) if b > 0 && b <= MAX_ENTITY as u64 => b as usize,
        Some(_) => return Err(format!("limits.bytes must be 1 to {MAX_ENTITY}")),
    };
    Ok(Kind {
        name: k.name.clone(),
        fields,
        spawn,
        max,
        mode,
        on_leave,
        position,
        speed,
        bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schemas_hash_as_the_shared_vectors_say() {
        let doc: serde_json::Value =
            serde_json::from_str(include_str!("../../../tests/vectors/schema-hash.json"))
                .expect("valid vectors");
        for v in doc["vectors"].as_array().expect("a list") {
            let describe = v["describe"].as_str().expect("a description").as_bytes();
            assert_eq!(format!("0x{:016x}", fnv1a(describe)), v["hash"], "{v}");
            assert_eq!(
                format!("0x{:08x}", legacy_fnv1a(describe)),
                v["legacy"],
                "{v}"
            );
        }
    }

    #[test]
    fn a_native_type_and_a_wrong_one_are_told_apart() {
        let empty = format!("0x{EMPTY_SCHEMA_HASH:016x}");
        let presence = r#"{"name":"irt_presence","fields":[{"name":"player","type":"string"},{"name":"name","type":"string"},{"name":"status","type":"json","writable":true},{"name":"connected","type":"bool"}]}"#;
        let manifest = format!(
            r#"{{"format":2,"types":{{"chat":{{"native":true,"schemaHash":"{empty}","schema":[{{"name":"state","fields":[]}},{{"name":"private","fields":[]}},{presence}],"stateVersion":1,"tickRate":30}},"x":{{"native":"relay"}},"m":{{"entry":"m.mjs"}},"w":{{"native":true,"tickRate":"fast"}}}}}}"#
        );
        let types = Types::parse(manifest.as_bytes()).expect("valid manifest");
        let chat = types.get("chat").expect("a native type");
        assert!(chat.kinds.is_empty());
        assert_eq!(chat.tick_rate, 30);
        assert!(types.get("x").is_err());
        assert!(
            types
                .get("w")
                .expect_err("a malformed native type")
                .contains("room type w")
        );
        let broken = Types::parse(b"{").map_or_else(Types::unreadable, |_| panic!("not JSON"));
        assert!(broken.get("chat").is_err());
        assert!(types.get("m").is_err());
        let any = Types::schemaless().get("any").expect("the empty schema");
        assert_eq!(any.hash, EMPTY_SCHEMA_HASH);
    }

    #[test]
    fn a_json_fields_initial_value_is_hashed_and_starts_new_entities() {
        let presence = r#"{"name":"irt_presence","fields":[{"name":"player","type":"string"},{"name":"name","type":"string"},{"name":"status","type":"json","writable":true},{"name":"connected","type":"bool"}]}"#;
        let manifest = |initial: &str, hash: &str| {
            format!(
                r#"{{"format":2,"types":{{"w":{{"native":true,"schemaHash":"{hash}","schema":[{{"name":"state","fields":[]}},{{"name":"private","fields":[]}},{{"name":"pile","fields":[{{"name":"cards","type":"json"{initial}}},{{"name":"n","type":"u8","writable":true}}]}},{presence}],"stateVersion":1,"tickRate":30}}}}}}"#
            )
        };
        // The hash packages/protocol/src/protocol.test.ts gives this schema.
        let with = manifest(r##","initial":"[\"ace\"]""##, "0x0124272e");
        let types = Types::parse(with.as_bytes()).expect("valid manifest");
        let w = types.get("w").expect("the schema hashes as the SDK's does");
        assert!(matches!(&w.kinds[0].defaults()[0], Value::Json(t) if t == r#"["ace"]"#));
        let without = Types::parse(manifest("", "0x0124272e").as_bytes()).expect("valid manifest");
        assert!(
            without
                .get("w")
                .expect_err("another hash")
                .contains("schemaHash")
        );
        let bad = Types::parse(manifest(r##","initial":"[\"ace\"""##, "0x0124272e").as_bytes())
            .expect("valid manifest");
        assert!(
            bad.get("w")
                .expect_err("not JSON")
                .contains("cards's initial value must be JSON")
        );
    }

    #[test]
    fn integers_from_json_must_fit_their_type() {
        let n = |v: i64| serde_json::Value::from(v);
        assert!(matches!(
            FieldType::U8.from_json(&n(255)),
            Ok(Value::Int(255))
        ));
        assert!(FieldType::U8.from_json(&n(256)).is_err());
        assert!(FieldType::I8.from_json(&n(-129)).is_err());
        assert!(FieldType::U8.from_json(&serde_json::json!(1.5)).is_err());
        let Ok(Value::F32(f)) = FieldType::F32.from_json(&serde_json::json!(0.1)) else {
            panic!("an f32");
        };
        assert_eq!(f, 0.1f32);
    }

    #[test]
    fn a_quat_is_four_f32s_held_at_length_1() {
        let q = FieldType::Quat
            .from_json(&serde_json::json!({ "x": 0, "y": 0, "z": 2, "w": 0 }))
            .expect("a quaternion");
        assert!(q.same(&Value::Quat([0.0, 0.0, 1.0, 0.0])));
        let bytes = irt_room_link::encode_with(|w| q.write(FieldType::Quat, w));
        assert_eq!(bytes.len(), 16);
        assert!(
            FieldType::Quat
                .read(&mut Reader::new(bytes))
                .expect("16 bytes")
                .same(&q)
        );
        for bad in [
            serde_json::json!({ "x": 0, "y": 0, "z": 0, "w": 0 }),
            serde_json::json!({ "x": 0, "y": 0, "z": 0 }),
            serde_json::json!([0, 0, 0, 1]),
        ] {
            assert!(FieldType::Quat.from_json(&bad).is_err(), "{bad}");
        }
        let field = Field {
            name: "rot".to_owned(),
            ty: FieldType::Quat,
            writable: true,
            range: None,
            initial: None,
            max: None,
        };
        assert!(field.accept(&Value::Quat([0.0, 0.0, 0.0, 0.0])).is_none());
        assert!(
            field
                .accept(&Value::Quat([f32::NAN, 0.0, 0.0, 1.0]))
                .is_none()
        );
        let half = field
            .accept(&Value::Quat([0.0, 0.0, 0.0, 0.5]))
            .expect("a rotation");
        assert!(half.same(&Value::Quat([0.0, 0.0, 0.0, 1.0])));
        assert!(
            FieldType::Quat
                .default_value()
                .same(&Value::Quat([0.0, 0.0, 0.0, 1.0]))
        );
    }

    #[test]
    fn a_strings_bound_is_hashed_and_counted_in_utf16_code_units() {
        let presence = r#"{"name":"irt_presence","fields":[{"name":"player","type":"string"},{"name":"name","type":"string"},{"name":"status","type":"json","writable":true},{"name":"connected","type":"bool"}]}"#;
        let manifest = |max: &str, hash: &str| {
            format!(
                r#"{{"format":2,"types":{{"w":{{"native":true,"schemaHash":"{hash}","schema":[{{"name":"state","fields":[]}},{{"name":"private","fields":[]}},{{"name":"pose","fields":[{{"name":"label","type":"string","writable":true{max}}},{{"name":"ry","type":"angle"}},{{"name":"rot","type":"quat","writable":true}}]}},{presence}],"stateVersion":1,"tickRate":30}}}}}}"#
            )
        };
        // The hashes packages/protocol/src/protocol.test.ts gives these schemas.
        let bounded = Types::parse(manifest(r#","max":16"#, "0xbcf76d81").as_bytes())
            .expect("valid manifest");
        let w = bounded
            .get("w")
            .expect("the schema hashes as the SDK's does");
        let unbounded =
            Types::parse(manifest("", "0x6bbea38b").as_bytes()).expect("valid manifest");
        assert!(unbounded.get("w").is_ok());
        let label = &w.kinds[0].fields[0];
        assert_eq!(label.max, Some(16));
        let s = |s: &str| Value::String(s.to_owned());
        assert!(label.accept(&s(&"😀".repeat(8))).is_some());
        assert!(label.accept(&s(&"😀".repeat(9))).is_none());
        assert!(label.accept(&s(&"é".repeat(16))).is_some());
        assert!(
            label
                .from_json(&serde_json::json!("x".repeat(17)))
                .expect_err("17 characters")
                .contains("limit of 16")
        );
        let bad =
            Types::parse(manifest(r#","max":0"#, "0xbcf76d81").as_bytes()).expect("valid manifest");
        assert!(
            bad.get("w")
                .expect_err("max 0")
                .contains("label's max must be 1 to 16384")
        );
        // What the SDK's writeValue writes for coerce("quat", { x: 0, y: 0.6, z: 0, w: 0.8 }).
        let rot = FieldType::Quat
            .from_json(&serde_json::json!({ "x": 0, "y": 0.6, "z": 0, "w": 0.8 }))
            .expect("a quaternion");
        let bytes = irt_room_link::encode_with(|w| rot.write(FieldType::Quat, w));
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "000000009a99193f00000000cdcc4c3f");
    }

    #[test]
    fn an_angle_is_an_f32_that_can_have_a_range_but_not_be_a_position() {
        let v = FieldType::Angle
            .from_json(&serde_json::json!(3.1))
            .expect("a number");
        let bytes = irt_room_link::encode_with(|w| v.write(FieldType::Angle, w));
        assert_eq!(bytes.len(), 4);
        let mut r = Reader::new(bytes);
        assert!(
            FieldType::Angle
                .read(&mut r)
                .expect("4 bytes")
                .same(&Value::F32(3.1))
        );
        let presence = r#"{"name":"irt_presence","fields":[{"name":"player","type":"string"},{"name":"name","type":"string"},{"name":"status","type":"json","writable":true},{"name":"connected","type":"bool"}]}"#;
        let manifest = |rules: &str| {
            format!(
                r#"{{"format":2,"types":{{"w":{{"native":true,"schemaHash":"0x0","schema":[{{"name":"state","fields":[]}},{{"name":"private","fields":[]}},{{"name":"car","fields":[{{"name":"x","type":"f32"}},{{"name":"ry","type":"angle"}}],"rules":{rules}}},{presence}],"stateVersion":1,"tickRate":30}}}}}}"#
            )
        };
        let ranged = Types::parse(manifest(r#"{"limits":{"ranges":{"ry":[-1,1]}}}"#).as_bytes())
            .expect("valid manifest");
        assert!(ranged.get("w").expect_err("hash 0").contains("schemaHash"));
        let placed = Types::parse(manifest(r#"{"position":["x","ry"]}"#).as_bytes())
            .expect("valid manifest");
        assert!(
            placed
                .get("w")
                .expect_err("an angle position")
                .contains("position field ry must be a numeric coordinate")
        );
    }
}
