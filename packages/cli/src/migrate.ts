import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_ROOM_TYPE, type ManifestKind, type Problem } from "@irtio/protocol";
import { type DeclaredKind, roomStateDeclarations } from "@irtio/room/host";
import { CliError, type Io, request } from "./api.js";
import { bundleRooms, CONFIG, inspectRoom, loadConfig, type SchemaChange, type SchemaCheck } from "./build.js";
import { roomTypes } from "./config.js";
import { findDev } from "./dev.js";

/** What `POST /projects/{p}/schema-check` returns: the live build's ID and its check, null when the live build has no such type. */
export interface SchemaCheckReply {
  build: string;
  check: (Omit<SchemaCheck, "result"> & { result: SchemaCheck["result"] | "refused" }) | null;
}

function prop(target: string, name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? `${target}.${name}` : `${target}[${JSON.stringify(name)}]`;
}

/** The changes a migration has to act on or that explain one: additions, removals and type changes. */
const SHOWN = new Set<SchemaChange["change"]>(["kind_added", "kind_removed", "field_added", "field_removed", "type_changed"]);

/**
 * A migration step to paste into defineRoom's `migrations`, from the control server's changes:
 * comments quoting them, then code that drops what the new build can't load, so room state wakes
 * with the step as it is. Changed types and renames are left to the reader, who knows how to
 * convert the values.
 */
export function migrationStep(name: string, from: number, all: readonly SchemaChange[], against = "the live build's"): string {
  const changes = all.filter((c) => SHOWN.has(c.change));
  const to = from + 1;
  const lines = [`// ${name}: room state from version ${from} to ${to}.`];
  if (changes.length === 0) {
    lines.push(`// The schema's room state is the same as ${against}, so this step only changes values.`);
  } else {
    lines.push(`// Compared with ${against}:`, ...changes.map((c) => `//   ${c.message}`));
  }
  const removes = changes.some((c) => c.change === "field_removed" || c.change === "kind_removed");
  const adds = changes.some((c) => c.change === "field_added" || c.change === "kind_added");
  if (removes && adds) lines.push("// A rename shows as a removal plus an addition: move the old values to the new name before deleting them.");
  lines.push(`${to}: (data) => {`);

  const act = (target: string, c: SchemaChange) =>
    c.change === "field_removed"
      ? `delete ${prop(target, c.field!)};`
      : `// ${c.kind}.${c.field} changed from ${c.from} to ${c.to}: convert ${prop(target, c.field!)} so it fits, or delete it.`;
  const fieldChanges = (scope: SchemaChange["scope"]) => changes.filter((c) => c.scope === scope && c.breaking && c.field !== undefined);
  const body: string[] = fieldChanges("state").map((c) => act("data.state", c));
  const privates = fieldChanges("private");
  if (privates.length) body.push("for (const values of Object.values(data.private)) {", ...privates.map((c) => `  ${act("values", c)}`), "}");
  for (const c of changes) {
    if (c.change === "kind_removed") body.push(`data.entities = data.entities.filter((e) => e.kind !== ${JSON.stringify(c.kind)});`);
  }
  const byKind = new Map<string, SchemaChange[]>();
  for (const c of fieldChanges("entity")) byKind.set(c.kind, [...(byKind.get(c.kind) ?? []), c]);
  if (byKind.size) {
    body.push("for (const e of data.entities) {");
    for (const [kind, cs] of byKind) body.push(`  if (e.kind === ${JSON.stringify(kind)}) {`, ...cs.map((c) => `    ${act("e.values", c)}`), "  }");
    body.push("}");
  }
  lines.push(...body.map((l) => `  ${l}`), "  return data;", "},");
  return lines.join("\n");
}

/** Whether every value of type `from` loads as type `to`, as the control server's schema check says. */
function widens(from: string, to: string): boolean {
  const wider: Record<string, string[]> = {
    u8: ["u16", "u32", "i16", "i32", "f32", "f64"],
    u16: ["u32", "i32", "f32", "f64"],
    u32: ["f64"],
    i8: ["i16", "i32", "f32", "f64"],
    i16: ["i32", "f32", "f64"],
    i32: ["f64"],
    f32: ["f64", "angle"],
    angle: ["f32", "f64"],
  };
  return wider[from]?.includes(to) === true;
}

/**
 * The changes from the kinds room state was saved with to a build's, as the control server's
 * schema check words them (crates/control/src/schema.rs). Room state holds each field's type
 * but not a string's bound, an initial value, or who may write a field, so changes to those
 * aren't found. Shared and private state match by position, entity kinds by name. `kinds` is a
 * schema's kinds without presence, which room state doesn't hold.
 */
export function roomStateChanges(stored: readonly DeclaredKind[], kinds: readonly ManifestKind[]): SchemaChange[] {
  const changes: SchemaChange[] = [];
  const add = (change: SchemaChange["change"], scope: SchemaChange["scope"], kind: string, message: string, field?: { field: string; from?: string; to?: string }) =>
    changes.push({ change, scope, kind, ...field, breaking: change === "kind_removed" || change === "field_removed" || change === "type_changed", message });
  const fields = (scope: SchemaChange["scope"], old: DeclaredKind, kind: ManifestKind) => {
    const name = kind.name;
    const after = new Set(kind.fields.map((f) => f.name));
    for (const f of old.fields) {
      if (!after.has(f.name)) add("field_removed", scope, old.name, `removed ${old.name}.${f.name} (${f.type}), so room state that has it won't load`, { field: f.name, from: f.type });
    }
    const before = new Map(old.fields.map((f) => [f.name, f.type]));
    for (const f of kind.fields) {
      const to = f.max === undefined ? f.type : `${f.type}(${f.max})`;
      const was = before.get(f.name);
      if (was === undefined) {
        const initial = f.initial === undefined ? undefined : [...f.initial].length > 40 ? `${[...f.initial].slice(0, 40).join("")}...` : f.initial;
        const loads = initial === undefined ? "; room state without it loads with its default value" : ` with initial value ${initial}; room state without it loads with that value`;
        add("field_added", scope, name, `added ${name}.${f.name} (${f.type})${loads}`, { field: f.name, to });
      } else if (was !== f.type) {
        const wider = widens(was, f.type);
        add(wider ? "type_widened" : "type_changed", scope, name, `changed ${name}.${f.name} from ${was} to ${f.type}${wider ? "; every stored value fits" : ", so its stored values won't load"}`, {
          field: f.name,
          from: was,
          to,
        });
      }
    }
  };
  for (const [i, [what, scope]] of ([["the shared state", "state"], ["the private state", "private"]] as const).entries()) {
    const [old, kind] = [stored[i]!, kinds[i]!];
    if (old.name !== kind.name) add("kind_renamed", scope, kind.name, `${what} is now kind ${kind.name}, not ${old.name}; room state is unaffected`);
    fields(scope, old, kind);
  }
  const olds = new Map(stored.slice(2).map((k) => [k.name, k]));
  const names = new Set(kinds.slice(2).map((k) => k.name));
  for (const old of stored.slice(2)) {
    if (!names.has(old.name)) add("kind_removed", "entity", old.name, `removed entity kind ${old.name}, so room state with ${old.name} entities won't load`);
  }
  for (const kind of kinds.slice(2)) {
    const old = olds.get(kind.name);
    if (old) fields("entity", old, kind);
    else add("kind_added", "entity", kind.name, `added entity kind ${kind.name}`);
  }
  return changes;
}

/**
 * The base of room state in a file: an irt dev saved state, its base and log batches each after
 * its length as 4 bytes little-endian, or a room's stored base on its own, as in .irt/data/rooms.
 */
export function roomStateBase(bytes: Uint8Array): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at + 4 <= bytes.length) at += 4 + view.getUint32(at, true);
  return at === bytes.length && bytes.length >= 4 ? bytes.subarray(4, 4 + view.getUint32(0, true)) : bytes;
}

/** The room state `irt migrate create --against` compares with: its version and kinds, its room type when known, and how the step names it. */
interface Against {
  version: number;
  kinds: DeclaredKind[];
  type?: string;
  label: string;
}

/**
 * Reads what `--against` names: a file, when a file of that name exists or it has a character
 * no room ID has, else a room of `slug` under the irt dev running in the project, which must be
 * irt dev's project.
 */
async function readAgainst(io: Io, root: string, slug: string, served: string, against: string): Promise<Against> {
  const path = resolve(io.cwd, against);
  const file = statSync(path, { throwIfNoEntry: false })?.isFile() === true;
  if (file || /[./\\]/.test(against)) {
    if (!file) throw new CliError(`there's no file ${against}`);
    try {
      return { ...roomStateDeclarations(roomStateBase(readFileSync(path))), label: `the room state in ${against}` };
    } catch (e) {
      throw new CliError(`${against} isn't an irt dev saved state or a room's stored base (${(e as Error).message}); pass a file from .irt/data/dev/saves or a base from .irt/data/rooms`);
    }
  }
  if (slug !== served) throw new CliError(`--against ${against} reads a room under irt dev, which runs ${served}, not ${slug}`);
  const dev = await findDev(root);
  if (!dev?.running) {
    throw new CliError(`there's no file ${against}, and irt dev isn't running in this project to read room ${against} from; start \`irt dev\`, or pass a saved state's file`);
  }
  let r;
  try {
    r = await request<{ type: string; bytes: number | null; version?: number | null; declared?: DeclaredKind[] | null }>(
      io,
      "GET",
      `/v1/dev/rooms/${encodeURIComponent(slug)}/${encodeURIComponent(against)}/stored`,
      { base: dev.url },
    );
  } catch (e) {
    if (e instanceof CliError && e.status === 404) throw new CliError(`irt dev has no room ${against} in ${slug}; \`irt rooms list --all\` lists its rooms`);
    throw e;
  }
  const stored = r.body;
  if (stored.bytes === null) throw new CliError(`room ${against} has no room state saved yet, so there's nothing to compare with`);
  if (stored.version == null || !stored.declared) throw new CliError("irt dev is older than this CLI and doesn't say what room state holds; restart it");
  return { version: stored.version, kinds: stored.declared, type: stored.type, label: `room ${against}'s room state` };
}

/**
 * `irt migrate create <name> [--type <room type>] [--against <room ID | file>]`: compares a room
 * type's schema here with the live build's, which the control server does, or with room state
 * under irt dev or in a file, and prints the next migration step, to paste into defineRoom.
 */
export async function migrate(io: Io, project: string | undefined, args: string[], type: string | undefined, against?: string): Promise<void> {
  const [sub, name, ...extra] = args;
  if (sub !== "create" || !name || extra.length) throw new CliError("usage: irt migrate create <name> [--type <room type>] [--against <room ID | file>]");
  const { root, config } = await loadConfig(io.cwd);
  const slug = project ?? config.project;
  const stored = against === undefined ? undefined : await readAgainst(io, root, slug, config.project, against);
  if (type !== undefined && stored?.type !== undefined && type !== stored.type) throw new CliError(`room ${against} is of room type ${stored.type}, not ${type}`);
  const types = roomTypes(config);
  const typeName = type ?? stored?.type ?? DEFAULT_ROOM_TYPE;
  const t = types[typeName];
  if (!t) {
    throw new CliError(`${CONFIG} has no room type ${typeName}${type ? "" : `; pick one with --type: ${Object.keys(types).join(", ")}`}`);
  }
  if (t.room === undefined) throw new CliError(`room type ${typeName} is a lobby or party, which has no room code to migrate with`);

  const dir = join(root, ".irt", "migrate");
  await bundleRooms(root, { ...config, rooms: { [typeName]: t } }, dir);
  const local = inspectRoom(join(dir, `${typeName}.mjs`), typeName);
  if (stored) {
    // A schema's last kind is presence, which room state doesn't hold.
    const changes = roomStateChanges(stored.kinds, local.kinds.slice(0, -1));
    printStep(io, name, typeName, stored.version, stored.label, local.stateVersion, changes, stored.label);
    return;
  }

  const reply = await request<SchemaCheckReply | Problem>(io, "POST", `/projects/${encodeURIComponent(slug)}/schema-check`, {
    body: { type: typeName, schema: local.kinds, stateVersion: local.stateVersion },
    allow: [409],
  });
  if (reply.status === 409) throw new CliError(`${slug} has no live build, so no room holds room state to migrate; deploy without a migration`);
  const { build, check } = reply.body as SchemaCheckReply;
  if (!check) throw new CliError(`the live build ${build} has no room type ${typeName}, so its rooms are all new and need no migration`);
  if (check.result === "unchecked" || check.fromVersion === null) {
    throw new CliError(`the live build ${build} was uploaded before builds carried their schema, so there's nothing to compare with and the control server doesn't check this deploy`);
  }

  printStep(io, name, typeName, check.fromVersion, `the live build ${build}`, local.stateVersion, check.changes);
}

function printStep(io: Io, name: string, type: string, from: number, where: string, here: number, changes: readonly SchemaChange[], against?: string): void {
  const breaking = changes.filter((c) => c.breaking).length;
  io.out(
    `room type ${type} is at version ${from} in ${where} and ${here} here; ${breaking === 0 ? "nothing in its room state needs a migration" : `${breaking} ${breaking === 1 ? "change needs" : "changes need"} one`}`,
  );
  io.out(
    here > from
      ? `add this to defineRoom's \`migrations\`, unless it has step ${from + 1} already:`
      : `set \`version: ${from + 1}\` in defineRoom and add this to its \`migrations\`:`,
  );
  io.out("");
  io.out(migrationStep(name, from, changes, against));
}
