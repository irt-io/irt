import { defineSchema, entity, json, type Field, type Fields, type FieldType, INT_RANGE, type Kind, MAX_ENTITY, type OnOwnerLeave, PRESENCE, type RuleOptions, type Schema, string } from "./entity.js";
import type { ManifestKind } from "./settings.js";

/**
 * How a native room treats a kind's entities, as kindRules gives them and a build's
 * manifest carries them. `ranges` maps a numeric field to its `[min, max]`.
 */
export interface KindRules {
  spawn: "self" | "anyone" | "leader" | "room";
  max?: number;
  /** `onLeave` is the kind's onOwnerLeave. */
  ownership: { mode: "fixed" | "free" | "unowned"; onLeave: OnOwnerLeave };
  position?: string[];
  limits: { speed?: number; bytes?: number; ranges: Record<string, [number, number]> };
}

/** The most entities of a kind `max` allows, and the most a native room holds. */
export const MAX_NATIVE_ENTITIES = 4096;

const NUMERIC = new Set<FieldType>(["u8", "u16", "u32", "i8", "i16", "i32", "f32", "f64", "angle"]);

/**
 * A kind's rules with their defaults, as a native room enforces them and a build's
 * manifest carries them. Throws an error naming the kind when they're invalid.
 */
export function kindRules(kind: Kind): KindRules {
  let rules = checked.get(kind);
  if (!rules) checked.set(kind, (rules = check(kind, kind.rules ?? {})));
  return rules;
}

const checked = new WeakMap<Kind, KindRules>();

function check(kind: Kind, opts: RuleOptions<Fields>): KindRules {
  const name = kind.name;
  const fail = (why: string) => {
    throw new Error(`${name}: ${why}`);
  };
  const oneOf = <T extends string>(what: string, v: unknown, allowed: readonly T[], dflt: T): T => {
    if (v === undefined) return dflt;
    if (!allowed.includes(v as T)) fail(`${what} is ${JSON.stringify(v)}; it must be ${allowed.map((a) => `"${a}"`).join(", ")}`);
    return v as T;
  };
  const numeric = (what: string, field: unknown): Field => {
    const i = typeof field === "string" ? kind.fieldIndex.get(field) : undefined;
    if (i === undefined) fail(`${what} names ${JSON.stringify(field)}, which isn't a field of ${name}`);
    const f = kind.fields[i!]!;
    if (!NUMERIC.has(f.type)) fail(`${what} names ${f.name}, a ${f.type} field; it must be numeric`);
    return f;
  };
  if (kind.hidden) fail("a hidden kind can't have rules, since no player sees its entities");
  const spawn = oneOf("spawn", opts.spawn, ["self", "anyone", "leader", "room"], "room");
  const own = opts.ownership ?? {};
  if (typeof own !== "object" || own === null) fail("ownership must be { mode }");
  for (const k of Object.keys(own)) if (k !== "mode") fail(`ownership.${k} isn't a rule; ownership has mode${k === "onLeave" ? ", and the kind's onOwnerLeave option says what an owner's leaving does" : ""}`);
  // The manifest carries onOwnerLeave as ownership.onLeave, as native room hosts read it.
  const ownership = {
    mode: oneOf("ownership.mode", own.mode, ["fixed", "free", "unowned"], "fixed"),
    onLeave: kind.onOwnerLeave ?? "room",
  };
  if (spawn === "self" && ownership.onLeave !== "delete") {
    fail('spawn "self" needs onOwnerLeave "delete", or a player who returns would get a second entity');
  }
  if (spawn === "self" && ownership.mode === "unowned") fail('spawn "self" gives each player their own entity, so ownership.mode can\'t be "unowned"');
  const rules: KindRules = { spawn, ownership, limits: { ranges: {} } };
  if (opts.max !== undefined) {
    if (spawn !== "anyone" && spawn !== "leader") fail(`max is for spawn "anyone" or "leader", not "${spawn}"`);
    if (!Number.isInteger(opts.max) || opts.max < 1 || opts.max > MAX_NATIVE_ENTITIES) fail(`max is ${opts.max}; it must be a whole number from 1 to ${MAX_NATIVE_ENTITIES}`);
    rules.max = opts.max;
  }
  if (opts.position !== undefined) {
    const p = opts.position;
    if (!Array.isArray(p) || p.length < 2 || p.length > 3) fail("position must list 2 or 3 numeric fields, such as [\"x\", \"y\"]");
    for (const f of p) if (numeric("position", f).type === "angle") fail(`position names ${f}, an angle field; it must be a coordinate`);
    if (new Set(p).size !== p.length) fail("position lists a field twice");
    rules.position = [...p];
  }
  const limits = opts.limits ?? {};
  if (typeof limits !== "object" || limits === null || Array.isArray(limits)) fail("limits must be an object, such as { speed: 10, hp: [0, 100] }");
  for (const [k, v] of Object.entries(limits)) {
    if (v === undefined) continue;
    if (k === "speed") {
      if (typeof v !== "number" || !(Number.isFinite(v) && v > 0)) fail(`limits.speed is ${JSON.stringify(v)}; it must be a positive number of units a second, so a field named speed can't have a range`);
      if (!rules.position) fail("limits.speed needs position, the fields it limits");
      rules.limits.speed = v as number;
      continue;
    }
    if (k === "bytes") {
      if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > MAX_ENTITY) fail(`limits.bytes is ${JSON.stringify(v)}; it must be a whole number from 1 to ${MAX_ENTITY}, so a field named bytes can't have a range`);
      rules.limits.bytes = v as number;
      continue;
    }
    const f = numeric(`limits.${k}`, k);
    if (!Array.isArray(v) || v.length !== 2 || !v.every((n) => typeof n === "number" && Number.isFinite(n)) || v[0]! > v[1]!) {
      fail(`limits.${k} must be [min, max], two finite numbers with min at most max`);
    }
    const [min, max] = v as [number, number];
    const range = INT_RANGE[f.type];
    if (range && (!Number.isInteger(min) || !Number.isInteger(max) || min < range[0] || max > range[1])) {
      fail(`limits.${k} is [${min}, ${max}]; ${k} is ${f.type}, so its range must be whole numbers from ${range[0]} to ${range[1]}`);
    }
    rules.limits.ranges[k] = [min, max];
  }
  return rules;
}


/** A kind's rules in the form entity() takes them. */
export function ruleOptions(rules: KindRules): RuleOptions<Fields> & { onOwnerLeave: OnOwnerLeave } {
  const { ranges, ...limits } = rules.limits;
  return {
    spawn: rules.spawn,
    max: rules.max,
    ownership: { mode: rules.ownership.mode },
    onOwnerLeave: rules.ownership.onLeave,
    position: rules.position,
    limits: { ...limits, ...ranges } as RuleOptions<Fields>["limits"],
  };
}

/** A schema's kinds as a native type's manifest carries them: with each entity kind's rules. */
export function manifestKinds(schema: Schema): ManifestKind[] {
  return schema.kinds.map((k, i) => ({
    name: k.name,
    fields: k.fields.map((f) => ({
      name: f.name,
      type: f.type,
      writable: f.writable,
      ownerOnly: f.restricted,
      ...(f.initial === undefined ? {} : { initial: f.initial }),
      ...(f.max === undefined ? {} : { max: f.max }),
    })),
    ...(i >= 2 && k !== schema.presence ? { rules: kindRules(k) } : {}),
  }));
}

/**
 * The schema of a native type, from its manifest's kinds, as manifestKinds wrote them: shared
 * and private state first and the presence kind last. Throws when they don't make a schema.
 */
export function nativeSchema(kinds: readonly ManifestKind[]): Schema {
  if (!Array.isArray(kinds) || kinds.length < 3 || kinds.at(-1)!.name !== PRESENCE.name) throw new Error("a schema lists the shared and private state, its entity kinds, then the presence kind");
  const kind = (k: ManifestKind) => {
    const fields = Object.fromEntries(k.fields.map((f) => [f.name, f.initial !== undefined ? json(JSON.parse(f.initial)) : f.max !== undefined ? string(f.max) : f.type])) as Fields;
    const pick = (flag: "writable" | "ownerOnly") => k.fields.filter((f) => f[flag]).map((f) => f.name);
    return entity(k.name, fields, { writable: pick("writable"), restricted: pick("ownerOnly"), ...(k.rules ? ruleOptions(k.rules) : {}) });
  };
  return defineSchema({ state: kind(kinds[0]!), private: kind(kinds[1]!), entities: kinds.slice(2, -1).map(kind) });
}
