import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { type BuildManifest, checkLobbies, defineSchema, hashHex, type LobbyCheckType, type ManifestKind, manifestKinds, type ManifestRoomType, readProblem } from "@irtio/protocol";
import { build as esbuild } from "esbuild";
import { CliError, type Io, request, self } from "./api.js";
import { type IrtConfig, type RoomType, roomTypes, validateConfig } from "./config.js";

export const CONFIG = "irt.config.ts";

/**
 * Finds irt.config.ts in `dir` or a parent, bundles it with esbuild and loads it in a child
 * process, so its imports resolve as they will at build time.
 */
export async function loadConfig(dir: string): Promise<{ root: string; config: IrtConfig }> {
  const at = projectRoot(dir);
  if (at === undefined) throw new CliError(`no ${CONFIG} here or in a parent directory; run \`irt init\` to create a project`);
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


/** The directory of the project `dir` is in: the nearest with an irt.config.ts, `dir` or a parent. */
export function projectRoot(dir: string): string | undefined {
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (existsSync(join(at, CONFIG))) return at;
    if (dirname(at) === at) return undefined;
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
      const at = relative(root, file).replaceAll("\\", "/");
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

/**
 * A lobby or party type as its manifest declares it: a native type with the empty schema, ticking
 * at 20, at the size its `maxPlayers` needs.
 */
export function lobbyManifest(t: Extract<RoomType, { native: true }>): ManifestRoomType {
  const none = defineSchema({});
  return { native: true, schemaHash: hex(none.hash), schema: manifestKinds(none), stateVersion: 1, tickRate: 20, size: t.size, ...(t.retention !== undefined && { retention: t.retention }), lobby: t.lobby };
}

/**
 * A field as a manifest carries it, made in the child process from the project's own SDK, which
 * names a restricted field `restricted` or, in older versions, `ownerOnly`.
 */
const MANIFEST_FIELD = "({ restricted, ownerOnly, ...f }) => ({ ...f, ownerOnly: (restricted ?? ownerOnly) === true })";

/**
 * Data files room code imports, since it can't read files at run time: a text file's import is
 * its contents as a string, a `.bin` file's a Uint8Array.
 */
const FILE_LOADERS = { ".txt": "text", ".csv": "text", ".tsv": "text", ".bin": "binary" } as const;

/**
 * Gives the bundle a `require`, so a CommonJS package's `require("events")` loads Node's module:
 * esbuild leaves a builtin's require to run, and an ES module has no `require` of its own.
 */
const REQUIRE_BANNER = 'import { createRequire as __irtCreateRequire } from "node:module"; const require = __irtCreateRequire(import.meta.url);';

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
    const r = await esbuild({ ...opts, bundle: true, format: "esm", banner: { js: REQUIRE_BANNER }, sourcemap: true, logLevel: "silent", metafile: true, loader: FILE_LOADERS });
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

/** How long loading a room module may take before it counts as hung, in milliseconds. */
const LOAD_TIMEOUT = 15_000;

/** Why a child process loading room type `name`'s module failed to run or finish. */
function loadFailed(name: string, e: Error): string {
  if ((e as NodeJS.ErrnoException).code === "ETIMEDOUT") {
    return `room type ${name}'s module didn't finish loading in ${LOAD_TIMEOUT / 1000} s; look for a loop or a top-level await that never ends`;
  }
  return `loading room type ${name} failed: ${e.message}`;
}

/**
 * What a build's manifest says about its bundled room: its schema hash, as clients send it in
 * `hello`, its kinds, shared and private state first, and its room state version. Loads the
 * room in a child process.
 */
export function inspectRoom(bundled: string, name: string): { hash: string; kinds: ManifestKind[]; stateVersion: number; behaviours: string[] } {
  const script = `
    let room;
    try {
      room = (await import(process.argv.at(-1))).default;
    } catch (e) {
      console.error(JSON.stringify(e instanceof Error ? e.message : String(e)));
      process.exit(4);
    }
    if (!room || typeof room !== "object") { console.error("no default export"); process.exit(3); }
    const s = room.schema;
    const hash = s && "0x" + s.hash.toString(16).padStart(typeof s.hash === "bigint" ? 16 : 8, "0");
    const schema = s ? { hash, kinds: s.kinds.map((k) => ({ name: k.name, fields: k.fields.map(${MANIFEST_FIELD}) })) } : null;
    console.log(JSON.stringify({ schema, version: room.version ?? 1, behaviours: Object.keys(room.bots ?? {}) }));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script, pathToFileURL(bundled).href], { encoding: "utf8", timeout: LOAD_TIMEOUT });
  if (r.error) throw new CliError(loadFailed(name, r.error));
  if (r.status === 3) throw new CliError(`room type ${name}'s module has no default export; export defineRoom's result as default`);
  // What room code printed as it loaded comes before the error's message.
  if (r.status === 4) throw new CliError(`loading room type ${name} failed: ${JSON.parse(r.stderr.trim().split("\n").at(-1)!)}`);
  if (r.status !== 0) throw new CliError(`loading room type ${name} failed: ${r.stderr.trim()}`);
  const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!) as { schema: { hash: string; kinds: ManifestKind[] } | null; version: unknown; behaviours: string[] };
  const schema = out.schema ?? { hash: hex(defineSchema({}).hash), kinds: defineSchema({}).kinds.map((k) => ({ name: k.name, fields: k.fields.map(({ restricted, ...f }) => ({ ...f, ownerOnly: restricted })) })) };
  const v = out.version;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_STATE_VERSION) {
    throw new CliError(`room type ${name}'s version is ${JSON.stringify(v)}; it must be an integer from 1 to ${MAX_STATE_VERSION}`);
  }
  return { hash: schema.hash, kinds: schema.kinds, stateVersion: v, behaviours: out.behaviours };
}

/** Starts the line voiceTypes' child prints before loading each room type, to name one that hangs. */
const LOADING = "irt: loading room type ";

/**
 * The room types whose bundled modules declare `voice` in defineRoom(), loaded in one child
 * process. A module that fails to load counts as having none; loading it reports the failure.
 * Throws when one doesn't finish loading.
 */
export function voiceTypes(modules: Record<string, string>): string[] {
  const script = `
    const out = [];
    for (const [name, path] of Object.entries(JSON.parse(process.argv.at(-1)))) {
      try {
        console.error(${JSON.stringify(LOADING)} + name);
        const room = (await import(path)).default;
        if (room && room.voice) out.push(name);
      } catch {}
    }
    console.log(JSON.stringify(out));
  `;
  const hrefs = Object.fromEntries(Object.entries(modules).map(([name, path]) => [name, pathToFileURL(path).href]));
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(hrefs)], { encoding: "utf8", timeout: LOAD_TIMEOUT });
  if (r.error) {
    const loading = r.stderr.split("\n").findLast((l) => l.startsWith(LOADING));
    throw new CliError(loadFailed(loading?.slice(LOADING.length) ?? Object.keys(modules).join(", "), r.error));
  }
  try {
    return JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "[]") as string[];
  } catch {
    return [];
  }
}

/**
 * A warning when voice is on in only one of the two places it needs: the project's
 * `voice.enabled`, without which clients get no voice token, and a room type's `voice`, without
 * which a room tells no client whom it hears.
 */
export function voiceWarning(enabled: boolean, types: string[]): string | undefined {
  if (types.length > 0 && !enabled) {
    const named = types.length === 1 ? `room type ${types[0]} declares` : `room types ${types.join(", ")} declare`;
    return `warning: ${named} voice, but the project's voice.enabled is off, so joinVoice() does nothing; set settings: { voice: { enabled: true } } in ${CONFIG}`;
  }
  if (types.length === 0 && enabled) {
    return "warning: the project's voice.enabled is on, but no room type declares voice in defineRoom(), so every player hears no one; add voice: { audible } to the room's definition";
  }
  return undefined;
}

function hex(hash: bigint): string {
  return hashHex(hash);
}

/** The control server's limit on a build's room state version. */
const MAX_STATE_VERSION = 2 ** 31 - 1;

function runSiteBuild(root: string, command: string): void {
  const r = spawnSync(command, { cwd: root, shell: true, stdio: "inherit" });
  if (r.status === 0) return;
  // irt dev runs the same command on every change, and two at once can break each other's output.
  const pid = runningDev(join(root, ".irt", "dev", "pid"));
  const dev = pid === undefined ? "" : `; this project's irt dev is running as process ${pid} and runs it too, so stop it and try again`;
  throw new CliError(`the site build command \`${command}\` failed with exit code ${r.status}, with its errors above${dev}`);
}

/** The process ID of a project's irt dev from its pid file, while that process runs and isn't this one. */
export function runningDev(pidFile: string): number | undefined {
  let pid: number;
  try {
    pid = Number(readFileSync(pidFile, "utf8"));
  } catch {
    return undefined;
  }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return undefined;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (e) {
    // EPERM: it runs, as another user.
    return (e as NodeJS.ErrnoException).code === "EPERM" ? pid : undefined;
  }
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

export const SDK_VERSION = "5.6.0";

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
    if (local) io.err(`${self(io)} migrate create <name>${type === "default" ? "" : ` --type ${type}`} prints the migration step these changes need`);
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
  const types: BuildManifest["types"] = {};
  const checked: Record<string, LobbyCheckType> = {};
  for (const [name, type] of Object.entries(roomTypes(config))) {
    let t: ManifestRoomType;
    if (type.native) {
      t = lobbyManifest(type);
      checked[name] = { native: true, size: type.size, lobby: type.lobby };
    } else {
      const { size, maxPlayers, retention, joinCode } = type;
      const settings = {
        ...(size !== undefined && { size }),
        ...(maxPlayers !== undefined && { maxPlayers }),
        ...(retention !== undefined && { retention }),
        ...(joinCode !== undefined && { joinCode: { length: joinCode.length } }),
      };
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
    project: config.project,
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
