import { join } from "node:path";
import { DEFAULT_ROOM_TYPE, type Problem } from "@irtio/protocol";
import { CliError, type Io, request } from "./api.js";
import { bundleRooms, CONFIG, inspectRoom, loadConfig, type SchemaChange, type SchemaCheck } from "./build.js";
import { roomTypes } from "./config.js";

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
export function migrationStep(name: string, from: number, all: readonly SchemaChange[]): string {
  const changes = all.filter((c) => SHOWN.has(c.change));
  const to = from + 1;
  const lines = [`// ${name}: room state from version ${from} to ${to}.`];
  if (changes.length === 0) {
    lines.push("// The schema's room state is the same as the live build's, so this step only changes values.");
  } else {
    lines.push("// Compared with the live build's:", ...changes.map((c) => `//   ${c.message}`));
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

/**
 * `irt migrate create <name> [--type <room type>]`: has the control server compare a room type's
 * schema here with the live build's, and prints the next migration step, to paste into defineRoom.
 */
export async function migrate(io: Io, project: string | undefined, args: string[], type: string | undefined): Promise<void> {
  const [sub, name, ...extra] = args;
  if (sub !== "create" || !name || extra.length) throw new CliError("usage: irt migrate create <name> [--type <room type>]");
  const { root, config } = await loadConfig(io.cwd);
  const slug = project ?? config.project;
  const types = roomTypes(config);
  const typeName = type ?? DEFAULT_ROOM_TYPE;
  const t = types[typeName];
  if (!t) {
    throw new CliError(`${CONFIG} has no room type ${typeName}${type ? "" : `; pick one with --type: ${Object.keys(types).join(", ")}`}`);
  }
  if (t.room === undefined) throw new CliError(`room type ${typeName} is native, and native rooms have no room code to migrate with`);

  const dir = join(root, ".irt", "migrate");
  await bundleRooms(root, { ...config, rooms: { [typeName]: t } }, dir);
  const local = inspectRoom(join(dir, `${typeName}.mjs`), typeName);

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

  const from = check.fromVersion;
  const breaking = check.changes.filter((c) => c.breaking).length;
  io.out(
    `room type ${typeName} is at version ${from} in the live build ${build} and ${local.stateVersion} here; ${breaking === 0 ? "nothing in its room state needs a migration" : `${breaking} ${breaking === 1 ? "change needs" : "changes need"} one`}`,
  );
  io.out(
    local.stateVersion > from
      ? `add this to defineRoom's \`migrations\`, unless it has step ${from + 1} already:`
      : `set \`version: ${from + 1}\` in defineRoom and add this to its \`migrations\`:`,
  );
  io.out("");
  io.out(migrationStep(name, from, check.changes));
}
