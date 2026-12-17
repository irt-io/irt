import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEFAULT_ROOM_TYPE,
  type ManifestKind,
  MAX_ROOM_TYPES,
  type ProjectSettings,
  type ResolvedLobby,
  resolveLobby,
  type RoomTypeSettings,
  nativeSchema,
  type Schema,
  validateRoomType,
  validateSettings,
  viewsCollection,
} from "@irtio/protocol";
import { isProjectSlug, type LocalServerOptions } from "./server.js";
import { WEBHOOK_SECRET } from "./webhooks.js";

export const USAGE = `usage: irt-room-host <room module or build directory>

The argument is a bundled room module, run as the room type default, or a directory holding a
build as irt build makes it: irt-build.json, room/ and site/. A build's site and settings are
served with its rooms, and each of its room types' modules loads when its first room starts.

With IRT_ROOM_HOST_SOCKET set, connects to the room host socket at that path, reporting IRT_BUILD.
Otherwise serves clients directly, configured by:

  IRT_PORT                   port to listen on, default 7350
  IRT_HOSTNAME               address to listen on, default 127.0.0.1
  IRT_DATA                   directory for room state and join codes, default .irt
  IRT_SIGNING_KEYS           comma-separated HS256 secrets that verify player tokens, at least
                             32 characters each; without it, the key in IRT_DATA/signing-key does
  IRT_GUEST_KEY              HS256 secret that signs guest tokens, at least 32 characters;
                             without it, the key in IRT_DATA/key does
  IRT_PUBLIC_URL             the address clients reach the room host at, such as
                             https://game.example.com, for public files' URLs; without it,
                             the address the room host listens on
  IRT_SETTINGS               project settings as JSON, such as {"players":{"guests":false}}
  IRT_SITE                   directory of a site to serve, for a room module
  IRT_CROSS_ORIGIN_ISOLATED  1 serves the site with COOP and COEP, for a room module
  IRT_LIVEKIT_URL            LiveKit server for voice, such as wss://voice.example.com
  IRT_LIVEKIT_KEY            its API key, default devkey
  IRT_LIVEKIT_SECRET         its API secret, default secret
  IRT_WEBHOOK_URL            http or https URL to send room and player events to, as webhooks
  IRT_WEBHOOK_SECRET         whsec_ secret that signs them; without it, the secret in
                             IRT_DATA/webhook-secret does, printed at startup
  IRT_INSPECTOR              1 serves the inspector at /v1/dev/, which shows every player's
                             private state, and the server API's room routes at
                             /v1/projects/<project>/rooms with no key; irt dev sets it
  IRT_EXIT_WITH_STDIN        1 drains and exits when stdin closes, as it does when the process
                             that started the room host dies; irt dev sets it
  IRT_RESET                  1 deletes every room in IRT_DATA, with its room state and
                             room-scoped entries, before serving, keeping player data, global
                             and player collections, replays, clips and keys; irt dev --reset
                             sets it, and left set it deletes them on every start`;

/** A configuration the room host can't start with; its message lists every problem, one per line. */
export class ConfigError extends Error {}

/** A room type as the room host runs it: a standard type's bundled module, or a native type's schema. */
export type HostRoomType = RoomTypeSettings &
  ({ module: string; native?: undefined } | { native: true; schema: Schema; tickRate: number; lobby?: ResolvedLobby; module?: undefined });

export type HostConfig =
  | { types: Record<string, HostRoomType>; socket: string; build: string; views?: string }
  | { types: Record<string, HostRoomType>; socket?: undefined; server: LocalServerOptions; exitWithStdin: boolean };

/** The shortest secret accepted, as the 32 random bytes of a hosted signing key are 43. */
const MIN_KEY = 32;

/** Reads the room host's configuration from its arguments and environment. Throws ConfigError. */
export function hostConfig(args: readonly string[], env: Record<string, string | undefined>): HostConfig {
  if (args.length !== 1 || !args[0]) throw new ConfigError(USAGE);
  const problems: string[] = [];
  const target = resolve(args[0]);
  let types: Record<string, HostRoomType> = { [DEFAULT_ROOM_TYPE]: { module: target } };
  let build: ReturnType<typeof readBuild>;
  if (!existsSync(target)) problems.push(`${args[0]} doesn't exist`);
  else if (statSync(target).isDirectory()) {
    build = readBuild(target, problems);
    types = build?.types ?? {};
  }
  if (env.IRT_ROOM_HOST_SOCKET) {
    fail(problems);
    return { types, socket: env.IRT_ROOM_HOST_SOCKET, build: env.IRT_BUILD ?? "", views: viewsCollection(build?.settings?.data) };
  }

  const port = env.IRT_PORT ?? "7350";
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) problems.push(`IRT_PORT is ${JSON.stringify(port)}; it must be a port number from 0 to 65535`);
  const hostname = env.IRT_HOSTNAME ?? "127.0.0.1";
  if (hostname === "") problems.push("IRT_HOSTNAME is empty; set it to an address such as 0.0.0.0, or unset it for 127.0.0.1");

  const dataDir = resolve(env.IRT_DATA ?? ".irt");
  try {
    mkdirSync(dataDir, { recursive: true });
    accessSync(dataDir, constants.W_OK);
  } catch (e) {
    problems.push(`IRT_DATA is ${dataDir}, which isn't a directory this user can write: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }

  const signingKeys = env.IRT_SIGNING_KEYS?.split(",").map((k) => k.trim());
  signingKeys?.forEach((k, i) => {
    if (k.length < MIN_KEY) problems.push(`IRT_SIGNING_KEYS key ${i + 1} is ${k.length} characters; each must be at least ${MIN_KEY}, such as the output of openssl rand -base64 32`);
  });
  const guestKey = env.IRT_GUEST_KEY;
  if (guestKey !== undefined && guestKey.length < MIN_KEY) {
    problems.push(`IRT_GUEST_KEY is ${guestKey.length} characters; it must be at least ${MIN_KEY}, such as the output of openssl rand -base64 32`);
  }
  if (guestKey !== undefined && signingKeys?.includes(guestKey)) problems.push("IRT_GUEST_KEY is also in IRT_SIGNING_KEYS; the guest key must be a key of its own");

  let settings: ProjectSettings | undefined;
  if (env.IRT_SETTINGS !== undefined) {
    try {
      settings = validateSettings(JSON.parse(env.IRT_SETTINGS), "IRT_SETTINGS");
    } catch (e) {
      problems.push(e instanceof SyntaxError ? `IRT_SETTINGS isn't JSON: ${e.message}` : (e as Error).message);
    }
  }
  if (build?.settings) settings = mergeSettings(build.settings, settings, problems);

  let publicUrl: string | undefined;
  if (env.IRT_PUBLIC_URL !== undefined) {
    let url: URL | undefined;
    try {
      url = new URL(env.IRT_PUBLIC_URL);
    } catch {
      // Reported below.
    }
    // Room URLs are /<project>/<room ID> at the root, so the room host can't sit under a path.
    if ((url?.protocol !== "http:" && url?.protocol !== "https:") || url.pathname !== "/" || url.search || url.hash) {
      problems.push(`IRT_PUBLIC_URL is ${JSON.stringify(env.IRT_PUBLIC_URL)}; it must be an http:// or https:// address with no path, such as https://game.example.com`);
    } else publicUrl = url.origin;
  }

  let site: LocalServerOptions["site"];
  if (build) {
    if (env.IRT_SITE !== undefined) problems.push("IRT_SITE is set, but the build directory serves its own site/; unset IRT_SITE");
    if (env.IRT_CROSS_ORIGIN_ISOLATED !== undefined) problems.push("IRT_CROSS_ORIGIN_ISOLATED is set, but the build sets site.crossOriginIsolated itself; unset it");
    if (build.site) site = { dir: build.site, crossOriginIsolated: build.crossOriginIsolated, spa: build.spa };
  } else if (env.IRT_SITE !== undefined) {
    const dir = resolve(env.IRT_SITE);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) problems.push(`IRT_SITE is ${dir}, which isn't a directory`);
    site = { dir, crossOriginIsolated: flag(env, "IRT_CROSS_ORIGIN_ISOLATED", problems) };
  }

  let livekit: LocalServerOptions["livekit"];
  if (env.IRT_LIVEKIT_URL !== undefined) {
    let url: URL | undefined;
    try {
      url = new URL(env.IRT_LIVEKIT_URL);
    } catch {
      // Reported below.
    }
    if (url?.protocol !== "ws:" && url?.protocol !== "wss:") problems.push(`IRT_LIVEKIT_URL is ${JSON.stringify(env.IRT_LIVEKIT_URL)}; it must be a ws:// or wss:// URL`);
    livekit = { url: env.IRT_LIVEKIT_URL, apiKey: env.IRT_LIVEKIT_KEY ?? "devkey", apiSecret: env.IRT_LIVEKIT_SECRET ?? "secret" };
  }

  let webhook: LocalServerOptions["webhook"];
  const webhookSecret = env.IRT_WEBHOOK_SECRET;
  if (webhookSecret !== undefined && !WEBHOOK_SECRET.test(webhookSecret)) {
    problems.push("IRT_WEBHOOK_SECRET isn't whsec_ and standard base64; unset it to use the secret the room host keeps in IRT_DATA/webhook-secret");
  }
  if (env.IRT_WEBHOOK_URL !== undefined) {
    let url: URL | undefined;
    try {
      url = new URL(env.IRT_WEBHOOK_URL);
    } catch {
      // Reported below.
    }
    if (url?.protocol !== "http:" && url?.protocol !== "https:") problems.push(`IRT_WEBHOOK_URL is ${JSON.stringify(env.IRT_WEBHOOK_URL)}; it must be an http:// or https:// URL`);
    webhook = { url: env.IRT_WEBHOOK_URL, secret: webhookSecret };
  } else if (webhookSecret !== undefined) problems.push("IRT_WEBHOOK_SECRET is set without IRT_WEBHOOK_URL; set the URL to send webhooks to, or unset the secret");

  const inspector = flag(env, "IRT_INSPECTOR", problems);
  const exitWithStdin = flag(env, "IRT_EXIT_WITH_STDIN", problems);
  const reset = flag(env, "IRT_RESET", problems);
  fail(problems);
  return { types, server: { dataDir, port: Number(port), hostname, signingKeys, guestKey, settings, site, livekit, inspector, webhook, project: build?.project, ...(publicUrl && { publicUrl }), ...(reset && { reset }) }, exitWithStdin };
}

function fail(problems: string[]): void {
  if (problems.length > 0) throw new ConfigError(problems.join("\n"));
}

function flag(env: Record<string, string | undefined>, name: string, problems: string[]): boolean {
  const v = env[name];
  if (v === undefined || v === "0" || v === "1") return v === "1";
  problems.push(`${name} is ${JSON.stringify(v)}; it must be 1 or 0`);
  return false;
}

/**
 * The parts of a build directory's irt-build.json the room host uses. Format 1, with one entry,
 * reads as one type named default.
 */
function readBuild(
  dir: string,
  problems: string[],
): { types: Record<string, HostRoomType>; site?: string; crossOriginIsolated: boolean | "credentialless"; spa: boolean; settings?: ProjectSettings; project?: string } | undefined {
  const path = join(dir, "irt-build.json");
  if (!existsSync(path)) {
    problems.push(`${dir} is a directory without an irt-build.json; pass a room module, or a build directory as irt build makes it`);
    return undefined;
  }
  let manifest: { format?: unknown; entry?: unknown; types?: unknown; site?: { crossOriginIsolated?: unknown; spa?: unknown }; settings?: unknown; project?: unknown };
  try {
    manifest = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    problems.push(`${path} isn't JSON: ${(e as Error).message}`);
    return undefined;
  }
  const entry = (name: string, at: string, e: unknown): HostRoomType => {
    if (typeof e !== "string" || !existsSync(join(dir, "room", e))) problems.push(`${path} names ${at} ${JSON.stringify(e)}, which isn't in ${join(dir, "room")}`);
    return { module: join(dir, "room", typeof e === "string" ? e : `${name}.mjs`) };
  };
  const types: Record<string, HostRoomType> = {};
  if (manifest.format === 1) types[DEFAULT_ROOM_TYPE] = entry(DEFAULT_ROOM_TYPE, "room entry", manifest.entry);
  else if (manifest.format === 2) {
    const declared = manifest.types;
    const n = typeof declared === "object" && declared !== null ? Object.keys(declared).length : 0;
    if (n < 1 || n > MAX_ROOM_TYPES || Array.isArray(declared)) problems.push(`${path} must declare 1 to ${MAX_ROOM_TYPES} room types in types`);
    for (const [name, t] of Object.entries(n > 0 ? (declared as Record<string, Record<string, unknown>>) : {})) {
      const settings: RoomTypeSettings = {
        size: t.size as RoomTypeSettings["size"],
        maxPlayers: t.maxPlayers as number,
        retention: t.retention as RoomTypeSettings["retention"],
        joinCode: t.joinCode as RoomTypeSettings["joinCode"],
      };
      try {
        validateRoomType(name, settings, t.native === true, `${path} types.${name}`);
      } catch (e) {
        problems.push((e as Error).message);
      }
      for (const k of Object.keys(settings) as (keyof RoomTypeSettings)[]) if (settings[k] === undefined) delete settings[k];
      if (t.native === true) {
        const at = `${path} types.${name}`;
        const rate = t.tickRate;
        if (typeof rate !== "number" || !Number.isInteger(rate) || rate < 1 || rate > 60) problems.push(`${at}.tickRate is ${JSON.stringify(rate)}; it must be an integer from 1 to 60`);
        try {
          const schema = nativeSchema(t.schema as ManifestKind[]);
          const given = t.lobby as Record<string, unknown> | undefined;
          // The manifest has every default filled in, `bots: null` among them.
          const lobby = given === undefined ? undefined : resolveLobby({ ...given, bots: given.bots ?? undefined }, `${at}.lobby`, settings.size);
          types[name] = { native: true, schema, tickRate: rate as number, ...settings, ...(lobby && { lobby }) };
        } catch (e) {
          problems.push(`${at}.schema: ${(e as Error).message}`);
        }
      } else if (t.native !== undefined) problems.push(`${path} types.${name}.native is ${JSON.stringify(t.native)}; it must be true`);
      else types[name] = { ...entry(name, `types.${name}.entry`, t.entry), ...settings };
    }
  } else problems.push(`${path} is build format ${JSON.stringify(manifest.format)}; this room host runs formats 1 and 2, so update @irtio/room`);
  let settings: ProjectSettings | undefined;
  try {
    if (manifest.settings !== undefined) settings = validateSettings(manifest.settings, `${path} settings`);
  } catch (e) {
    problems.push((e as Error).message);
  }
  const site = join(dir, "site");
  return {
    types,
    site: existsSync(site) && statSync(site).isDirectory() ? site : undefined,
    crossOriginIsolated: manifest.site?.crossOriginIsolated === "credentialless" ? "credentialless" : manifest.site?.crossOriginIsolated === true,
    spa: manifest.site?.spa === true,
    settings,
    // Builds made before irt build recorded the project don't name it.
    ...(typeof manifest.project === "string" && isProjectSlug(manifest.project) && { project: manifest.project }),
  };
}

/**
 * The build's settings with IRT_SETTINGS filling in the rest. As with a hosted project, a
 * setting the build declares is the build's, so IRT_SETTINGS setting it too is a problem.
 */
function mergeSettings(build: ProjectSettings, operator: ProjectSettings | undefined, problems: string[]): ProjectSettings {
  const out: Record<string, Record<string, unknown>> = {};
  const b = build as Record<string, Record<string, unknown> | undefined>;
  const o = (operator ?? {}) as Record<string, Record<string, unknown> | undefined>;
  for (const group of new Set([...Object.keys(b), ...Object.keys(o)])) {
    for (const k of Object.keys(o[group] ?? {})) {
      if (b[group] && Object.hasOwn(b[group], k)) problems.push(`IRT_SETTINGS sets ${group}.${k}, which the build declares in irt.config.ts; remove it from one of them`);
    }
    out[group] = { ...o[group], ...b[group] };
  }
  return out as ProjectSettings;
}
