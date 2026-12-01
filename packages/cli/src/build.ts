import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { type BuildManifest, checkLobbies, defineSchema, entity, hashHex, type LobbyCheckType, type FieldType, json, kindRules, type OnOwnerLeave, type ManifestKind, manifestKinds, type ManifestRoomType, readProblem, type RuleOptions, string } from "@irtio/protocol";
import { build as esbuild } from "esbuild";
import { CliError, type Io, request } from "./api.js";
import { type IrtConfig, resolvedLobbies, roomTypes, validateConfig } from "./config.js";

export const CONFIG = "irt.config.ts";

/**
 * Finds irt.config.ts in `dir` or a parent, bundles it with esbuild and loads it in a child
 * process, so its imports resolve as they will at build time.
 */
export async function loadConfig(dir: string): Promise<{ root: string; config: IrtConfig }> {
  let at = resolve(dir);
  while (!existsSync(join(at, CONFIG))) {
    const up = dirname(at);
    if (up === at) throw new CliError(`no ${CONFIG} here or in a parent directory; run \`irt init\` to create a project`);
    at = up;
  }
  const bundled = join(at, ".irt", "config.mjs");
  await bundle({ entryPoints: [join(at, CONFIG)], outfile: bundled, platform: "node", target: "node24" });
  const script = `
    try {
      const config = (await import(process.argv.at(-1))).default;
      console.log(JSON.stringify(config ?? null));
    } catch (e) {
      console.error(e && e.message ? e.message : String(e));
      process.exit(3);
    }
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script, pathToFileURL(bundled).href], { encoding: "utf8" });
  if (r.status !== 0) throw new CliError(`${CONFIG}: ${r.stderr.trim().split("\n")[0]}`);
  try {
    return { root: at, config: validateConfig(JSON.parse(r.stdout)) };
  } catch (e) {
    throw new CliError(`${CONFIG}: ${(e as Error).message}`);
  }
}


/**
 * The script of a command a package installs, from the nearest node_modules that has the
 * package, to run with Node. Windows can't spawn the shims in node_modules/.bin.
 */
export function findBin(from: string, pkg: string, name = pkg): string | undefined {
  let at = resolve(from);
  for (;;) {
    const dir = join(at, "node_modules", pkg);
    if (existsSync(join(dir, "package.json"))) {
      const { bin } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { bin?: string | Record<string, string> };
      const script = typeof bin === "string" ? bin : bin?.[name];
      return script === undefined ? undefined : join(dir, script);
    }
    const up = dirname(at);
    if (up === at) return undefined;
    at = up;
  }
}

/**
 * Runs `tsc --noEmit` with the project's tsconfig.json, printing its errors and throwing when it
 * finds any. Esbuild drops types without checking them, so this is the only place a build sees
 * type errors. A project without tsconfig.json isn't checked.
 */
export function typecheck(io: Io, root: string): void {
  if (!existsSync(join(root, "tsconfig.json"))) return;
  const tsc = findBin(root, "typescript", "tsc");
  if (!tsc) throw new CliError("tsconfig.json is here but typescript isn't installed; run npm install -D typescript, or pass --no-typecheck");
  const r = spawnSync(process.execPath, [tsc, "--noEmit", "--pretty", "false", "-p", root], { cwd: root, encoding: "utf8" });
  if (r.status === 0) return;
  if (r.error) throw new CliError(`couldn't run tsc at ${tsc}: ${r.error.message}; pass --no-typecheck to build without it`);
  for (const line of `${r.stdout}${r.stderr}`.trimEnd().split("\n")) if (line) io.err(line);
  throw new CliError(`the project has type errors (tsc exited with ${r.status ?? r.signal}); fix them, or pass --no-typecheck to build anyway`);
}

/**
 * Node's modules room code may import with no warning: those that compute, which work the same
 * in every room host. The rest, such as the file system, network servers and child processes,
 * a room host may not offer, so room code reaches the network with `fetch` and keeps its data
 * in room state, player data and collections.
 */
export const ROOM_NODE_MODULES = ["assert", "buffer", "crypto", "events", "path", "querystring", "string_decoder", "timers", "url", "util", "zlib"];

/**
 * Bundles each standard room type's module and its dependencies into one ES module,
 * `{dir}/{type}.mjs`, and returns the absolute paths of the files they were bundled from.
 * `warn` gets a line for each project file that imports a Node module ROOM_NODE_MODULES leaves out.
 */
export async function bundleRooms(root: string, config: IrtConfig, dir: string, warn: (line: string) => void = () => {}): Promise<string[]> {
  const inputs = new Set<string>();
  const warned = new Set<string>();
  for (const [name, t] of Object.entries(roomTypes(config))) {
    if (t.room === undefined) continue;
    const entry = join(root, t.room);
    if (!existsSync(entry)) throw new CliError(`${CONFIG} names room type ${name}'s module ${t.room}, which doesn't exist`);
    const bundled = await bundle({ entryPoints: [entry], outfile: join(dir, `${name}.mjs`), platform: "node", target: "node24" });
    for (const input of bundled.inputs) inputs.add(input);
    for (const { file, module } of bundled.builtins) {
      const at = relative(root, file);
      const key = `${at} ${module}`;
      if (at.startsWith("..") || at.split(/[\\/]/).includes("node_modules") || warned.has(key)) continue;
      warned.add(key);
      warn(
        `warning: ${at} imports ${module}, which a room host may not offer; room code can rely on web APIs such as fetch and on node:${ROOM_NODE_MODULES.join(", node:")} (see https://irt.io/docs/room/one-page#runtime)`,
      );
    }
  }
  return [...inputs];
}

/** A native type as its manifest declares it, from its schema module or the empty schema. */
export interface NativeType {
  schemaHash: string;
  schema: ManifestKind[];
  tickRate: number;
}

/** The most bytes of JSON a native type's schema may be in the manifest, as the control server allows. */
const MAX_NATIVE_SCHEMA = 64 * 1024;

/**
 * Bundles each native type's schema module into `{dir}/{type}.mjs` and loads it, refusing a
 * schema a native room can't serve; a native type without one has the empty schema. Returns the
 * types and the absolute paths of the files they were bundled from.
 */
export async function nativeTypes(root: string, config: IrtConfig, dir: string): Promise<{ types: Record<string, NativeType>; inputs: string[] }> {
  const types: Record<string, NativeType> = {};
  const inputs = new Set<string>();
  for (const [name, t] of Object.entries(roomTypes(config))) {
    if (!t.native) continue;
    const tickRate = t.tickRate ?? 20;
    if (t.schema === undefined) {
      const none = defineSchema({});
      types[name] = { schemaHash: hex(none.hash), schema: manifestKinds(none), tickRate };
      continue;
    }
    const entry = join(root, t.schema);
    if (!existsSync(entry)) throw new CliError(`${CONFIG} names room type ${name}'s schema ${t.schema}, which doesn't exist`);
    const out = join(dir, `${name}.mjs`);
    for (const input of (await bundle({ entryPoints: [entry], outfile: out, platform: "node", target: "node24" })).inputs) inputs.add(input);
    types[name] = { ...inspectSchema(out, name), tickRate };
  }
  return { types, inputs: [...inputs] };
}

interface LoadedKind {
  name: string;
  fields: { name: string; type: FieldType; writable: boolean; ownerOnly: boolean; initial?: string; max?: number }[];
  hidden: boolean;
  rules: RuleOptions<any> | null;
  onOwnerLeave: OnOwnerLeave | null;
}

/**
 * Loads a bundled schema module in a child process and makes its schema again here, so this
 * copy of the SDK checks its rules: a native type's schema hash and its kinds with their rules.
 */
function inspectSchema(bundled: string, name: string): Omit<NativeType, "tickRate"> {
  const script = `
    const s = (await import(process.argv.at(-1))).default;
    if (!s || !Array.isArray(s.kinds) || (typeof s.hash !== "bigint" && typeof s.hash !== "number")) { console.error("no schema"); process.exit(3); }
    const hash = "0x" + s.hash.toString(16).padStart(typeof s.hash === "bigint" ? 16 : 8, "0");
    const kinds = s.kinds.map((k) => ({ name: k.name, fields: k.fields, hidden: k.hidden === true, rules: k.rules ?? null, onOwnerLeave: k.onOwnerLeave ?? null }));
    console.log(JSON.stringify({ hash, kinds, input: s.input !== undefined, events: (s.events ?? []).length > 0, calls: Object.keys(s.calls?.parse ?? {}) }));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script, pathToFileURL(bundled).href], { encoding: "utf8" });
  if (r.status === 3) throw new CliError(`room type ${name}'s schema module has no schema as its default export; export defineSchema's result as default`);
  if (r.status !== 0) throw new CliError(`loading room type ${name}'s schema failed: ${r.stderr.trim().split("\n").find((l) => /Error/.test(l)) ?? r.stderr.trim()}`);
  const out = JSON.parse(r.stdout) as { hash: string; kinds: LoadedKind[]; input: boolean; events: boolean; calls: string[] };
  const fail = (why: string) => {
    throw new CliError(`room type ${name} is a native room, whose schema has only entity kinds that every player sees; ${why}`);
  };
  const [state, priv] = out.kinds;
  if (state!.fields.length > 0 || priv!.fields.length > 0) fail("its state and private kinds must have no fields");
  if (out.input) fail("it can't declare an input kind");
  if (out.events) fail("it can't declare events");
  if (out.calls.length > 0) fail(`it can't declare calls, such as ${out.calls[0]}`);
  const entities = out.kinds.slice(2, -1);
  for (const k of entities) {
    if (k.hidden) fail(`${k.name} is hidden`);
    if (k.fields.some((f) => f.ownerOnly)) fail(`${k.name} has owner-only fields`);
  }
  let schema;
  try {
    const kind = (k: LoadedKind) =>
      entity(k.name, Object.fromEntries(k.fields.map((f) => [f.name, f.initial !== undefined ? json(JSON.parse(f.initial)) : f.max !== undefined ? string(f.max) : f.type])), { writable: k.fields.filter((f) => f.writable).map((f) => f.name), ...(k.rules ?? {}), ...(k.onOwnerLeave ? { onOwnerLeave: k.onOwnerLeave } : {}) });
    schema = defineSchema({ state: kind(state!), private: kind(priv!), entities: entities.map(kind) });
    for (const k of schema.entities) kindRules(k);
  } catch (e) {
    throw new CliError(`room type ${name}'s schema: ${(e as Error).message}`);
  }
  if (hex(schema.hash) !== out.hash) throw new CliError(`room type ${name}'s schema hashes differently in this CLI's @irtio/protocol than in the project's; install matching versions`);
  const kinds = manifestKinds(schema);
  const size = Buffer.byteLength(JSON.stringify(kinds));
  if (size > MAX_NATIVE_SCHEMA) throw new CliError(`room type ${name}'s schema is ${size} bytes of JSON in the manifest; the limit is ${MAX_NATIVE_SCHEMA}`);
  return { schemaHash: hex(schema.hash), schema: kinds };
}

/**
 * Bundles with esbuild, returning the absolute paths of its inputs and the Node modules each
 * imports that ROOM_NODE_MODULES leaves out.
 */
async function bundle(opts: {
  entryPoints: string[];
  outfile: string;
  platform: "node" | "browser";
  target: string;
}): Promise<{ inputs: string[]; builtins: { file: string; module: string }[] }> {
  try {
    const r = await esbuild({ ...opts, bundle: true, format: "esm", sourcemap: true, logLevel: "silent", metafile: true });
    const builtins: { file: string; module: string }[] = [];
    for (const [input, { imports }] of Object.entries(r.metafile.inputs)) {
      for (const i of imports) {
        const bare = i.path.replace(/^node:/, "");
        const top = bare.split("/")[0]!;
        if (!i.external || !isBuiltin(i.path) || ROOM_NODE_MODULES.includes(top)) continue;
        builtins.push({ file: resolve(input), module: i.path.startsWith("node:") ? i.path : `node:${i.path}` });
      }
    }
    return { inputs: Object.keys(r.metafile.inputs).map((input) => resolve(input)), builtins };
  } catch (e) {
    const errors = (e as { errors?: { text: string; location?: { file: string; line: number } }[] }).errors;
    const first = errors?.[0];
    if (!first) throw e;
    const where = first.location ? `${first.location.file}:${first.location.line}: ` : "";
    throw new CliError(`bundling failed: ${where}${first.text}`);
  }
}

/**
 * What a build's manifest says about its bundled room: its schema hash, as clients send it in
 * `hello`, its kinds, shared and private state first, and its room state version. Loads the
 * room in a child process.
 */
export function inspectRoom(bundled: string, name: string): { hash: string; kinds: ManifestKind[]; stateVersion: number; behaviours: string[] } {
  const script = `
    const room = (await import(process.argv.at(-1))).default;
    if (!room || typeof room !== "object") { console.error("no default export"); process.exit(3); }
    const s = room.schema;
    const hash = s && "0x" + s.hash.toString(16).padStart(typeof s.hash === "bigint" ? 16 : 8, "0");
    const schema = s ? { hash, kinds: s.kinds.map((k) => ({ name: k.name, fields: k.fields })) } : null;
    console.log(JSON.stringify({ schema, version: room.version ?? 1, behaviours: Object.keys(room.bots ?? {}) }));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script, pathToFileURL(bundled).href], { encoding: "utf8" });
  if (r.status === 3) throw new CliError(`room type ${name}'s module has no default export; export defineRoom's result as default`);
  if (r.status !== 0) throw new CliError(`loading room type ${name} failed: ${r.stderr.trim().split("\n").find((l) => /Error/.test(l)) ?? r.stderr.trim()}`);
  const out = JSON.parse(r.stdout) as { schema: { hash: string; kinds: ManifestKind[] } | null; version: unknown; behaviours: string[] };
  const schema = out.schema ?? { hash: hex(defineSchema({}).hash), kinds: defineSchema({}).kinds.map((k) => ({ name: k.name, fields: [...k.fields] })) };
  const v = out.version;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_STATE_VERSION) {
    throw new CliError(`room type ${name}'s version is ${JSON.stringify(v)}; it must be an integer from 1 to ${MAX_STATE_VERSION}`);
  }
  return { hash: schema.hash, kinds: schema.kinds, stateVersion: v, behaviours: out.behaviours };
}

function hex(hash: bigint): string {
  return hashHex(hash);
}

/** The control server's limit on a build's room state version. */
const MAX_STATE_VERSION = 2 ** 31 - 1;

function runSiteBuild(root: string, command: string): void {
  const r = spawnSync(command, { cwd: root, shell: true, stdio: "inherit" });
  if (r.status !== 0) throw new CliError(`the site build command \`${command}\` failed with exit code ${r.status}`);
}

/** A manifest's `site`, which says how the site is served. */
export function siteManifest(config: IrtConfig): { crossOriginIsolated: boolean | "credentialless"; spa: boolean } {
  return { crossOriginIsolated: config.site?.crossOriginIsolated ?? false, spa: config.site?.spa === true };
}

/** Runs the site's build and copies its files into `dir`. Resolves false when there's no site. */
export function stageSite(root: string, config: IrtConfig, dir: string): boolean {
  if (!config.site) return false;
  if (config.site.build) runSiteBuild(root, config.site.build);
  const src = join(root, config.site.dir);
  if (!existsSync(src)) throw new CliError(`${CONFIG} names site.dir ${config.site.dir}, which doesn't exist${config.site.build ? " after site.build ran" : ""}`);
  mkdirSync(dir, { recursive: true });
  cpSync(src, dir, { recursive: true });
  return true;
}

export const SDK_VERSION = "5.1.0";

/**
 * One change to a room type's room state, as the control server's schema check classifies it.
 * `scope` says where the kind's records are in `RoomState`; `from` and `to` are a field's type
 * before and after, such as `string(8)`.
 */
export interface SchemaChange {
  change: "kind_added" | "kind_removed" | "kind_renamed" | "field_added" | "field_removed" | "type_changed" | "type_widened" | "writable_changed" | "owner_only_changed" | "initial_changed";
  scope: "state" | "private" | "entity";
  kind: string;
  field?: string;
  from?: string;
  to?: string;
  breaking: boolean;
  message: string;
}

/** How the control server compared a room type's room state with the live build's at make-live. */
export interface SchemaCheck {
  result: "unchanged" | "compatible" | "migrated" | "rollback" | "unchecked" | "no_room_state";
  fromVersion: number | null;
  toVersion: number | null;
  changes: SchemaChange[];
}

/**
 * Makes a build live and returns lines saying how each room type's room state compares with the
 * build it replaced, and the address the control server serves the build's site at: `null` for a
 * build without a site, and `undefined` from a control server too old to say. Throws when the control server refuses a breaking change, after listing each one, or the
 * removal of a type that rooms still have. `local` says the build is the project's code here,
 * for which `irt migrate create` prints the missing step.
 */
export async function makeLive(io: Io, project: string, id: string, local = false): Promise<{ schema: string[]; siteUrl: string | null | undefined }> {
  const path = `${project}/builds/${encodeURIComponent(id)}/live`;
  const r = await request<{
    schemaChecks?: Record<string, SchemaCheck> | null;
    siteUrl?: string | null;
    code?: string;
    detail?: string;
    roomType?: string;
    changes?: SchemaChange[];
  }>(io, "POST", path, { allow: [409] });
  if (r.status === 409) {
    const { code, detail = "conflict" } = readProblem(r.body);
    const type = r.body.roomType;
    if (code === "type_removed") {
      io.err(`build ${id} isn't live; it drops room type ${type}, which rooms still have records of`);
      throw new CliError(detail);
    }
    if (code !== "schema_change") throw new CliError(`POST ${path} failed with 409: ${detail}`);
    io.err(`build ${id} isn't live; these changes to room type ${type}'s room state need a version bump and a migration:`);
    for (const c of r.body.changes ?? []) if (c.breaking) io.err(`  ${c.message}`);
    if (local) io.err(`irt migrate create <name>${type === "default" ? "" : ` --type ${type}`} prints the migration step these changes need`);
    throw new CliError(detail);
  }
  return {
    schema: Object.entries(r.body.schemaChecks ?? {}).flatMap(([type, check]) => schemaLines(type, check)),
    siteUrl: r.body.siteUrl,
  };
}

function schemaLines(type: string, check: SchemaCheck): string[] {
  const { fromVersion: from, toVersion: to } = check;
  const changes = check.changes.map((c) => `  ${c.message}`);
  const head = `room state of type ${type}`;
  switch (check.result) {
    case "unchecked":
      return [`${head}: not compared with the live build's, since one of the builds predates builds carrying their schema`];
    case "unchanged":
      return [`${head}: unchanged, at version ${to}${changes.length ? "; other schema changes:" : ""}`, ...changes];
    case "compatible":
      return [`${head}: compatible, at version ${to}; rooms wake from the live build's room state without a migration:`, ...changes];
    case "no_room_state":
      return [
        `${head}: changed at version ${to} without a migration, which is allowed because no room the project keeps holds room state at version ${to}; rooms created or woken from now on start from this build's schema:`,
        ...changes,
      ];
    case "migrated":
      return [`${head}: version ${from} to ${to}; rooms run this build's migrations when they wake${changes.length ? ":" : ""}`, ...changes];
    case "rollback":
      return [
        `${head}: version ${from} to ${to}, a rollback; rooms at a newer version wake from their room state from before the migration, losing progress since then; rooms with none kept, such as rooms created since or whose kept state expired after 7 days, fail to wake`,
      ];
  }
}

/**
 * Builds the project into a tarball in the format the control server takes: irt-build.json in
 * format 2, room/ with each standard room type's bundled module, and site/ with the site's files.
 */
export async function buildProject(root: string, config: IrtConfig, outDir: string, warn?: (line: string) => void): Promise<{ tarball: string; types: BuildManifest["types"]; files: string[] }> {
  const stage = join(outDir, "stage");
  rmSync(stage, { recursive: true, force: true });
  await bundleRooms(root, config, join(stage, "room"), warn);
  const native = (await nativeTypes(root, config, join(outDir, "schema"))).types;
  const types: BuildManifest["types"] = {};
  const lobbies = resolvedLobbies(config);
  const checked: Record<string, LobbyCheckType> = {};
  for (const [name, type] of Object.entries(roomTypes(config))) {
    const { size, maxPlayers, retention } = type;
    const settings = { ...(size !== undefined && { size }), ...(maxPlayers !== undefined && { maxPlayers }), ...(retention !== undefined && { retention }) };
    let t: ManifestRoomType;
    if (type.native) {
      t = { native: true, ...native[name]!, stateVersion: 1, ...settings, ...(lobbies[name] && { lobby: lobbies[name] }) };
      checked[name] = { native: true, size, maxPlayers, lobby: lobbies[name] };
    } else {
      const schema = inspectRoom(join(stage, "room", `${name}.mjs`), name);
      t = { entry: `${name}.mjs`, schemaHash: schema.hash, schema: schema.kinds, stateVersion: schema.stateVersion, ...settings };
      checked[name] = { size, maxPlayers, behaviours: schema.behaviours };
    }
    types[name] = t;
  }
  // A lobby's bots run a behaviour of the target's room module, which only bundling shows.
  try {
    checkLobbies(checked, "rooms");
  } catch (e) {
    throw new CliError(`${CONFIG}: ${(e as Error).message}`);
  }
  const hasSite = stageSite(root, config, join(stage, "site"));
  const manifest: Omit<BuildManifest, "site"> & { site: ReturnType<typeof siteManifest> } = {
    format: 2,
    sdk: SDK_VERSION,
    site: siteManifest(config),
    ...(config.settings ? { settings: config.settings } : {}),
    types,
  };
  writeFileSync(join(stage, "irt-build.json"), JSON.stringify(manifest, null, 2));
  const files = ["irt-build.json", ...walk(join(stage, "room"), stage), ...(hasSite ? walk(join(stage, "site"), stage) : [])];
  const tarball = join(outDir, "build.tar.gz");
  writeFileSync(tarball, gzipSync(tar(files.map((f) => ({ path: f, data: readFileSync(join(stage, f)) })))));
  return { tarball, types, files };
}

function walk(dir: string, base: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p, base));
    else out.push(relative(base, p).split("\\").join("/"));
  }
  return out;
}

/** Writes a ustar archive of regular files. */
export function tar(files: { path: string; data: Uint8Array }[]): Uint8Array {
  const blocks: Uint8Array[] = [];
  const enc = new TextEncoder();
  for (const f of files) {
    const header = new Uint8Array(512);
    const path = enc.encode(f.path);
    let name = path;
    let prefix = new Uint8Array(0);
    if (path.length > 100) {
      const cut = f.path.lastIndexOf("/", 155);
      if (cut <= 0 || path.length - cut - 1 > 100) throw new CliError(`${f.path} is too long a path for a build`);
      prefix = enc.encode(f.path.slice(0, cut));
      name = enc.encode(f.path.slice(cut + 1));
    }
    const octal = (n: number, width: number) => enc.encode(n.toString(8).padStart(width - 1, "0") + "\0");
    header.set(name, 0);
    header.set(octal(0o644, 8), 100);
    header.set(octal(0, 8), 108);
    header.set(octal(0, 8), 116);
    header.set(octal(f.data.length, 12), 124);
    header.set(octal(0, 12), 136);
    header.fill(0x20, 148, 156);
    header[156] = 0x30;
    header.set(enc.encode("ustar\0"), 257);
    header.set(enc.encode("00"), 263);
    header.set(prefix, 345);
    let sum = 0;
    for (const b of header) sum += b;
    header.set(enc.encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
    blocks.push(header, f.data, new Uint8Array((512 - (f.data.length % 512)) % 512));
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of blocks) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}
