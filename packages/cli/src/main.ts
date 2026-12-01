import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readProblem } from "@irtio/protocol";
import { apiBase, CliError, forgetToken, type Io, projectUrl, request, requestText, saveToken, stream } from "./api.js";
import { buildProject, loadConfig, makeLive, typecheck } from "./build.js";
import { dev, roomLabel } from "./dev.js";
import { init } from "./init.js";
import { migrate } from "./migrate.js";
import { simulateCommand } from "./simulate.js";
import { skill } from "./skill.js";

export const USAGE = `usage: irt <command> [options]

  login                     sign in with the device flow and save a token
  logout                    forget the saved token
  init [dir]                scaffold a project in dir (default: the current directory),
                            for the --project slug or one named after dir
  dev [--port 7350]         run the room host and site locally, restarting on changes
  simulate [--players 8] [--ticks <n> | --seconds <n>] [--seed <n>] [--script irt.sim.ts]
           [--behaviour walk,chat,idle] [--rtt <ms>] [--jitter <ms>] [--loss <0-1>] [--drops <n>]
           [--cheaters <n>] [--max-tick-bytes <n>] [--trace .irt/simulate/trace.jsonl] [--type <room type>]
                            run the room locally with simulated players, check invariants each
                            tick and write a trace; exits 1 when an invariant fails; --type
                            picks the room type, default the type named default
  build [--out .irt/build] [--no-typecheck]
                            typecheck with the project's tsconfig.json, then bundle each room
                            type and the site into a build tarball
  deploy [--no-live] [--no-typecheck]
                            build, upload, and make the build live
  logs [--follow] [--since <time>] [--room <id>]
                            each line shows its room, and its type when that isn't default
  rooms list [--public] [--all] | show <id> | profile <id> | create [id] [--type <room type>] [--public] [--join-code] [--retention <value>] | delete <id> | send <id> <json> | fetch <id> <path> [--method <method>] [--data <body>]
                            list shows active rooms only; --all adds hibernated ones; send
                            sends a native room a message; fetch sends room code's fetch a
                            request and prints its response
  secrets list | set <name> <value> | unset <name>
  bans list | add <player> [--reason <text>] [--for <30m|12h|7d>] | remove <player>
  projects list | create <slug> [name] | delete <slug> --yes
  api-keys list | create <name> | delete <id>
  signing-keys list | create | delete <id>
  webhooks show | set <url> | unset | rotate-secret
                            the project's webhook URL, and a new signing secret for it
  whoami                    show who the saved login or IRT_TOKEN acts as
  status                    show the project, its live build and its active rooms
  usage [--from <date>] [--to <date>]
                            room-hours, traffic and cost by day (default: the last 30 days)
  stats [--build <id>] [--from <time>] [--to <time>]
                            each build's players, rooms, errors and tick cost (default: the
                            last 24 hours), or one build's by minute (default: the last hour)
  migrate create <name> [--type <room type>]
                            compare the room type's schema here with the live build's and print
                            the next migration step, with the changes it needs, for defineRoom
  rollback [build-id]       make the build before the live one, or build-id, live again
  restart [room-id]         move running rooms, or one, onto the live build now; clients reconnect
  skill install [--dir <path>] [--force]
                            write the agent skill to .claude/skills/irt/SKILL.md, or to --dir
  mcp [--allow-writes]      serve the docs and the project's builds, rooms and logs to a coding
                            agent over MCP on stdio; --allow-writes adds tools that change them

  --project <slug>          the project, instead of irt.config.ts's
  IRT_API_URL               the control server API (default https://api.irt.io/v1)
  IRT_ROOMS_URL             where deployed projects' rooms are (default https://rooms.irt.io)
  IRT_TOKEN                 an API key or personal token, instead of the saved login`;

/** USAGE's lines for one command, such as `irt rooms --help` prints, or undefined for none. */
export function usageOf(command: string): string | undefined {
  const lines = USAGE.split("\n");
  const at = lines.findIndex((l) => l === `  ${command}` || l.startsWith(`  ${command} `));
  if (at < 0) return undefined;
  let end = at + 1;
  while (end < lines.length && /^ {6,}\S/.test(lines[end]!) && !lines[end]!.startsWith("  --")) end++;
  const common = lines.slice(lines.findIndex((l) => l.startsWith("  --project")));
  return [`usage: irt ${lines[at]!.trim()}`, ...lines.slice(at + 1, end), "", ...common].join("\n");
}

const OPTIONS = {
  project: { type: "string" },
  port: { type: "string" },
  out: { type: "string" },
  since: { type: "string" },
  room: { type: "string" },
  follow: { type: "boolean" },
  public: { type: "boolean" },
  all: { type: "boolean" },
  "join-code": { type: "boolean" },
  retention: { type: "string" },
  type: { type: "string" },
  "no-live": { type: "boolean" },
  "no-typecheck": { type: "boolean" },
  "allow-writes": { type: "boolean" },
  from: { type: "string" },
  to: { type: "string" },
  build: { type: "string" },
  yes: { type: "boolean" },
  reason: { type: "string" },
  for: { type: "string" },
  method: { type: "string" },
  data: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

/** Runs the CLI and returns its exit code. Errors print as one line on stderr. */
export async function run(argv: string[], io: Io): Promise<number> {
  try {
    await dispatch(argv, io);
    return 0;
  } catch (e) {
    io.err(`irt: ${e instanceof CliError ? e.message : `unexpected error: ${(e as Error).message ?? String(e)}`}`);
    return 1;
  }
}

async function dispatch(argv: string[], io: Io): Promise<void> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    io.out(USAGE);
    return;
  }
  if (command === "skill") return skill(io, rest);
  if (command === "simulate") return simulateCommand(io, rest);
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (e) {
    throw new CliError(`${(e as Error).message}; see \`irt help\``);
  }
  const { values: flags, positionals: args } = parsed;
  const help = flags.help ? usageOf(command) : undefined;
  if (help) {
    io.out(help);
    return;
  }
  const project = async () => {
    if (flags.project) return flags.project;
    return (await loadConfig(io.cwd)).config.project;
  };
  const p = async () => `/projects/${encodeURIComponent(await project())}`;

  switch (command) {
    case "login":
      return login(io);
    case "logout":
      io.out(forgetToken(io) ? "logged out" : "not logged in");
      return;
    case "init": {
      const r = init(resolve(io.cwd, args[0] ?? "."), flags.project);
      io.out(`created ${r.root} for the project ${r.slug}`);
      io.out(
        flags.project
          ? "the slug is `project` in irt.config.ts"
          : "the slug comes from the directory's name; to change it, edit `project` in irt.config.ts or run irt init with --project <slug>",
      );
      const cd = args[0] ? `cd ${args[0]}, ` : "";
      const exists = await projectExists(io, r.slug);
      const create = exists === true ? "" : `npx @irtio/cli projects create ${r.slug}${exists === undefined ? " if it doesn't exist yet" : ""}, `;
      io.out(`next: ${cd}npm install, ${create}then npx @irtio/cli dev`);
      return;
    }
    case "dev": {
      const { root, config } = await loadConfig(io.cwd);
      const port = flags.port === undefined ? 7350 : Number(flags.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new CliError(`--port ${flags.port} isn't a port number`);
      const server = await dev(io, root, config, port);
      // With IRT_HOSTNAME set to every interface, the address it listens on isn't one to open, and the inspector answers only on localhost.
      const local = server.url.replace(/\/\/(0\.0\.0\.0|\[::\])(?=:)/, "//localhost");
      io.out(`irt dev: ${local} serves ${config.site ? "the site and room host" : "the room host"}; watching for changes`);
      io.out(`irt dev: the project URL is ${server.project}${config.site ? ", which the site's pages declare" : ""}`);
      io.out(`irt dev: inspect rooms at ${local}/v1/dev/`);
      // SIGTERM and SIGHUP too, or the room host outlives irt dev and keeps the port.
      await new Promise<void>((done) => {
        let stopping = false;
        const stop = () => {
          if (stopping) return;
          stopping = true;
          void server.close().then(done);
        };
        for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, stop);
      });
      return;
    }
    case "build": {
      const { root, config } = await loadConfig(io.cwd);
      if (!flags["no-typecheck"]) typecheck(io, root);
      const r = await buildProject(root, config, resolve(io.cwd, flags.out ?? join(root, ".irt", "build")), (line) => io.err(line));
      io.out(`built ${r.tarball} (${r.files.length} files)`);
      for (const line of typeLines(r.types)) io.out(line);
      return;
    }
    case "deploy": {
      const { root, config } = await loadConfig(io.cwd);
      const slug = flags.project ?? config.project;
      if (!flags["no-typecheck"]) typecheck(io, root);
      const r = await buildProject(root, config, join(root, ".irt", "build"), (line) => io.err(line));
      const up = await request<{ id: string }>(io, "POST", `/projects/${encodeURIComponent(slug)}/builds`, {
        raw: { data: readFileSync(r.tarball), type: "application/gzip" },
      });
      if (flags["no-live"]) {
        io.out(`uploaded build ${up.body.id}; make it live with the dashboard or \`irt deploy\``);
        return;
      }
      const live = await makeLive(io, `/projects/${encodeURIComponent(slug)}`, up.body.id, true);
      io.out(`deployed build ${up.body.id} to ${slug}; it's live`);
      for (const line of live.schema) io.out(line);
      // A control server from before siteUrl serves sites only on irt-serve.com.
      const site = live.siteUrl === undefined && r.files.some((f) => f.startsWith("site/")) ? `https://${slug}.irt-serve.com` : live.siteUrl;
      if (site) io.out(`  site:    ${site}`);
      io.out(`  project: ${projectUrl(io, slug)}, which room URLs resolve against`);
      return;
    }
    case "logs": {
      const query = new URLSearchParams();
      if (flags.since) query.set("since", flags.since);
      if (flags.room) query.set("room", flags.room);
      if (flags.follow) {
        query.set("follow", "1");
        await stream(io, `${await p()}/logs?${query}`, (data) => io.out(logLine(data)));
        return;
      }
      const r = await request<{ lines: unknown[] }>(io, "GET", `${await p()}/logs${query.size ? `?${query}` : ""}`);
      const lines = r.body.lines ?? [];
      for (const line of lines) io.out(logLine(line));
      if (lines.length === 0) {
        io.out(
          `no log lines${flags.room ? ` from room ${flags.room}` : ""}${flags.since ? ` since ${flags.since}` : ""}: logs hold what room code prints and the errors of rooms and room hosts, so quiet rooms write none`,
        );
      }
      return;
    }
    case "rooms":
      return rooms(io, await p(), args, flags);
    case "secrets":
      return secrets(io, await p(), args);
    case "bans":
      return bans(io, await p(), args, flags);
    case "projects":
      return projects(io, args, flags);
    case "api-keys":
      return apiKeys(io, await p(), args);
    case "signing-keys":
      return signingKeys(io, await p(), args);
    case "webhooks":
      return webhooks(io, await p(), args);
    case "whoami":
      return whoami(io);
    case "status":
      return status(io, await p());
    case "usage":
      return usage(io, await p(), flags);
    case "stats":
      return stats(io, await p(), flags);
    case "migrate":
      return migrate(io, flags.project, args, flags.type);
    case "rollback":
      return rollback(io, await project(), args[0]);
    case "restart":
      return restart(io, await p(), args[0]);
    case "mcp": {
      // Imported here so that other commands don't load the MCP SDK.
      const { serve } = await import("./mcp/server.js");
      return serve({ request: (method, path, opts) => request(io, method, path, opts), project, allowWrites: flags["allow-writes"] === true });
    }
    default:
      throw new CliError(`unknown command ${command}; see \`irt help\``);
  }
}

function logLine(line: unknown): string {
  let l = line;
  if (typeof l === "string") {
    try {
      l = JSON.parse(l);
    } catch {
      return l as string;
    }
  }
  if (l && typeof l === "object") {
    const { at, room, roomType, stream: s, line: text } = l as Record<string, unknown>;
    if (typeof text === "string") return [at, typeof room === "string" ? roomLabel(room, roomType) : "-", s, text].filter((x) => x !== undefined && x !== "").join(" ");
  }
  return JSON.stringify(l);
}

async function login(io: Io): Promise<void> {
  const start = await request<{ deviceCode: string; userCode: string; verificationUrl: string; expiresIn: number; interval: number }>(io, "POST", "/auth/device", {
    auth: false,
  });
  const d = start.body;
  io.out(`open ${d.verificationUrl} and enter the code ${d.userCode}`);
  const deadline = Date.now() + d.expiresIn * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.max(0, d.interval) * 1000));
    const r = await request<{ token?: string }>(io, "POST", "/auth/device/token", {
      auth: false,
      body: { deviceCode: d.deviceCode },
      allow: [400],
    });
    if (r.status === 200 && r.body.token) {
      saveToken(io, r.body.token);
      io.out(`logged in to ${apiBase(io)}`);
      return;
    }
    if (readProblem(r.body).code !== "pending") break;
  }
  throw new CliError("the device code expired before it was approved; run `irt login` again");
}

async function rooms(
  io: Io,
  p: string,
  args: string[],
  flags: { public?: boolean; all?: boolean; "join-code"?: boolean; retention?: string; type?: string; method?: string; data?: string },
): Promise<void> {
  const [sub, id, json] = args;
  const room = (x: string | undefined) => {
    if (!x) throw new CliError(`irt rooms ${sub} needs a room ID`);
    return `${p}/rooms/${encodeURIComponent(x)}`;
  };
  switch (sub) {
    case "list": {
      const query = new URLSearchParams();
      if (flags.public) query.set("public", "1");
      if (flags.all) query.set("status", "all");
      let listed = 0;
      for (let cursor: string | null = null; ; ) {
        if (cursor) query.set("cursor", cursor);
        const r: { body: { rooms: { id: string; status: string; players: number }[]; cursor?: string | null } } = await request(
          io,
          "GET",
          `${p}/rooms${query.size ? `?${query}` : ""}`,
        );
        for (const x of r.body.rooms) io.out(`${x.id}  ${x.status}  ${x.players} players`);
        listed += r.body.rooms.length;
        cursor = r.body.cursor ?? null;
        if (!cursor) break;
      }
      if (listed === 0) io.out(flags.all ? "no rooms" : "no active rooms; irt rooms list --all includes hibernated ones");
      return;
    }
    case "show": {
      const r = await request<RoomInfo>(io, "GET", room(id));
      const x = r.body;
      io.out(`${x.id}  ${x.status}  ${x.players} players`);
      io.out(`build ${x.build ?? "none yet"}, ${x.size}, ${x.public ? "public" : "not public"}${x.joinCode ? `, join code ${x.joinCode}` : ""}`);
      io.out(x.stateBytes == null ? "room state: none saved yet" : `room state: ${sizeOf(x.stateBytes)} as last saved; a room stops at 32 MB`);
      return;
    }
    case "profile": {
      const r = await request<{ window: number; profile: Record<string, { count: number; p50: number; p95: number; max: number }> }>(io, "GET", `${room(id)}/profile`);
      const phases = Object.entries(r.body.profile);
      if (phases.length === 0) {
        io.out(`no ticks in the last window; the room's profile covers the second before its last stats frame`);
        return;
      }
      io.out(`last ${r.body.window} ms, in milliseconds:`);
      for (const [phase, s] of phases) io.out(`${phase.padEnd(14)} ${String(s.count).padStart(5)} × p50 ${s.p50}  p95 ${s.p95}  max ${s.max}`);
      return;
    }
    case "create": {
      const body: Record<string, unknown> = { public: flags.public === true, joinCode: flags["join-code"] === true };
      if (id) body.id = id;
      if (flags.type !== undefined) body.type = flags.type;
      if (flags.retention !== undefined) body.retention = flags.retention;
      const r = await request<{ id: string; joinCode: string | null }>(io, "POST", `${p}/rooms`, { body });
      io.out(`created room ${r.body.id}${r.body.joinCode ? ` with join code ${r.body.joinCode}` : ""}`);
      return;
    }
    case "delete":
      await request(io, "DELETE", room(id), { allow: [204] });
      io.out(`deleted room ${id}`);
      return;
    case "send": {
      let message: unknown;
      try {
        message = JSON.parse(json ?? "");
      } catch {
        throw new CliError(`the message must be JSON, such as '{"type":"reset"}'`);
      }
      const r = await request(io, "POST", `${room(id)}/messages`, { body: { message } });
      io.out(JSON.stringify(r.body ?? null));
      return;
    }
    case "fetch": {
      const path = json;
      if (!path?.startsWith("/")) throw new CliError("irt rooms fetch needs the path below /fetch, starting with /, such as /scores?top=10");
      const method = (flags.method ?? (flags.data === undefined ? "GET" : "POST")).toUpperCase();
      const data = flags.data;
      let type = "text/plain";
      if (data !== undefined) {
        try {
          JSON.parse(data);
          type = "application/json";
        } catch {
          // Plain text, sent as it is.
        }
      }
      const r = await requestText(io, method, `${room(id)}/fetch${path}`, data === undefined ? undefined : { data: new TextEncoder().encode(data), type });
      if (r.status >= 400) throw new CliError(`${method} ${path} failed with ${r.status}: ${r.text.slice(0, 500)}`);
      if (r.text !== "") io.out(r.text);
      return;
    }
    default:
      throw new CliError(`use ${usageOf("rooms")!.split("\n")[0]!.replace(/^usage: /, "")}`);
  }
}

interface RoomInfo {
  id: string;
  status: string;
  players: number;
  build: string | null;
  size: string;
  public: boolean;
  joinCode: string | null;
  stateBytes?: number | null;
}

function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function secrets(io: Io, p: string, args: string[]): Promise<void> {
  const [sub, name, value] = args;
  const path = () => {
    if (!name) throw new CliError(`irt secrets ${sub} needs a secret name`);
    return `${p}/secrets/${encodeURIComponent(name)}`;
  };
  switch (sub) {
    case "list": {
      const r = await request<{ secrets: { name: string }[] }>(io, "GET", `${p}/secrets`);
      if (r.body.secrets.length === 0) io.out("no secrets");
      for (const s of r.body.secrets) io.out(s.name);
      return;
    }
    case "set":
      if (value === undefined) throw new CliError("use irt secrets set <name> <value>");
      await request(io, "PUT", path(), { body: { value }, allow: [204] });
      io.out(`set ${name}`);
      return;
    case "unset":
      await request(io, "DELETE", path(), { allow: [204] });
      io.out(`unset ${name}`);
      return;
    default:
      throw new CliError("use irt secrets list, set <name> <value> or unset <name>");
  }
}

/** A ban's length, such as 30m, 12h or 7d, in milliseconds. */
function banLength(s: string): number {
  const m = /^([1-9][0-9]*)([mhd])$/.exec(s);
  if (!m) throw new CliError(`--for ${s} isn't a length; use minutes, hours or days, such as 30m, 12h or 7d`);
  return Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"];
}

async function bans(io: Io, p: string, args: string[], flags: { reason?: string; for?: string }): Promise<void> {
  const [sub, player] = args;
  const need = () => {
    if (!player) throw new CliError(`irt bans ${sub} needs a player ID`);
    return player;
  };
  switch (sub) {
    case "list": {
      const r = await request<{ bans: { player: string; reason: string | null; expiresAt: string | null }[] }>(io, "GET", `${p}/bans`);
      if (r.body.bans.length === 0) io.out("no bans");
      for (const b of r.body.bans) io.out([b.player, b.expiresAt ? `until ${b.expiresAt}` : "permanent", b.reason ?? ""].filter(Boolean).join("  "));
      return;
    }
    case "add": {
      const body: Record<string, unknown> = { player: need() };
      if (flags.reason !== undefined) body.reason = flags.reason;
      if (flags.for !== undefined) body.expiresAt = new Date(Date.now() + banLength(flags.for)).toISOString();
      const r = await request<{ expiresAt: string | null }>(io, "POST", `${p}/bans`, { body });
      io.out(`banned ${player}${r.body.expiresAt ? ` until ${r.body.expiresAt}` : ""}; their connections close within seconds`);
      return;
    }
    case "remove":
      await request(io, "DELETE", `${p}/bans/${encodeURIComponent(need())}`, { allow: [204] });
      io.out(`unbanned ${player}`);
      return;
    default:
      throw new CliError("use irt bans list, add <player> [--reason <text>] [--for <length>] or remove <player>");
  }
}

async function projects(io: Io, args: string[], flags: { yes?: boolean }): Promise<void> {
  const [sub, slug, name] = args;
  switch (sub) {
    case "list": {
      const r = await request<{ projects: { slug: string; name: string }[] }>(io, "GET", "/projects");
      if (r.body.projects.length === 0) io.out("no projects; create one with irt projects create <slug>");
      for (const x of r.body.projects) io.out(`${x.slug}  ${x.name}`);
      return;
    }
    case "create":
      if (!slug) throw new CliError("use irt projects create <slug> [name]");
      await request(io, "POST", "/projects", { body: { slug, name: name ?? slug } });
      io.out(`created project ${slug}`);
      return;
    case "delete":
      if (!slug) throw new CliError("use irt projects delete <slug> --yes");
      if (!flags.yes) {
        throw new CliError(
          `deleting ${slug} stops its site and rooms for good, and its slug can never be used again, not even by you; run irt projects delete ${slug} --yes`,
        );
      }
      await request(io, "DELETE", `/projects/${encodeURIComponent(slug)}`, { allow: [204] });
      io.out(`deleted project ${slug}; the slug ${slug} is never reused`);
      return;
    default:
      throw new CliError("use irt projects list, create <slug> [name] or delete <slug> --yes");
  }
}

async function apiKeys(io: Io, p: string, args: string[]): Promise<void> {
  const [sub, arg] = args;
  switch (sub) {
    case "list": {
      const r = await request<{ apiKeys: { id: string; name: string; prefix: string; createdAt: string }[] }>(io, "GET", `${p}/api-keys`);
      if (r.body.apiKeys.length === 0) io.out("no API keys; create one with irt api-keys create <name>");
      for (const k of r.body.apiKeys) io.out(`${k.id}  ${k.name}  ${k.prefix}...  created ${k.createdAt}`);
      return;
    }
    case "create": {
      if (!arg) throw new CliError("use irt api-keys create <name>");
      const r = await request<{ id: string; key: string }>(io, "POST", `${p}/api-keys`, { body: { name: arg } });
      io.out(`created API key ${arg} (${r.body.id}); it's shown only this once:`);
      io.out(r.body.key);
      return;
    }
    case "delete":
      if (!arg) throw new CliError("use irt api-keys delete <id>, with an ID from irt api-keys list");
      await request(io, "DELETE", `${p}/api-keys/${encodeURIComponent(arg)}`, { allow: [204] });
      io.out(`deleted API key ${arg}`);
      return;
    default:
      throw new CliError("use irt api-keys list, create <name> or delete <id>");
  }
}

/** Whether the project exists, or undefined when there's no login or the API can't say. */
async function projectExists(io: Io, slug: string): Promise<boolean | undefined> {
  try {
    const r = await request(io, "GET", `/projects/${encodeURIComponent(slug)}`, { allow: [403, 404], timeout: 2000 });
    return r.status === 200 ? true : r.status === 404 ? false : undefined;
  } catch (e) {
    if (e instanceof CliError) return undefined;
    throw e;
  }
}

async function signingKeys(io: Io, p: string, args: string[]): Promise<void> {
  const [sub, arg] = args;
  switch (sub) {
    case "list": {
      const r = await request<{ signingKeys: { id: string; createdAt: string }[] }>(io, "GET", `${p}/signing-keys`);
      if (r.body.signingKeys.length === 0) io.out("no signing keys; create one with irt signing-keys create");
      for (const k of r.body.signingKeys) io.out(`${k.id}  created ${k.createdAt}`);
      return;
    }
    case "create": {
      const r = await request<{ id: string; secret: string }>(io, "POST", `${p}/signing-keys`);
      io.out(`created signing key ${r.body.id}; its secret is shown only this once:`);
      io.out(r.body.secret);
      return;
    }
    case "delete":
      if (!arg) throw new CliError("use irt signing-keys delete <id>, with an ID from irt signing-keys list");
      await request(io, "DELETE", `${p}/signing-keys/${encodeURIComponent(arg)}`, { allow: [204] });
      io.out(`deleted signing key ${arg}; player tokens it signed no longer connect`);
      return;
    default:
      throw new CliError("use irt signing-keys list, create or delete <id>");
  }
}

async function webhooks(io: Io, p: string, args: string[]): Promise<void> {
  const [sub, url] = args;
  const setUrl = async (webhookUrl: string | null) => {
    await request(io, "PATCH", p, { body: { settings: { webhookUrl } } });
  };
  switch (sub) {
    case "show": {
      const r = await request<{ settings: { webhookUrl?: string | null } }>(io, "GET", p);
      io.out(r.body.settings.webhookUrl ?? "no webhook URL; set one with irt webhooks set <url>");
      return;
    }
    case "set":
      if (!url) throw new CliError("use irt webhooks set <url>, an https URL");
      await setUrl(url);
      io.out(`events go to ${url}; they're sent once the project has a secret, from irt webhooks rotate-secret`);
      return;
    case "unset":
      await setUrl(null);
      io.out("no webhook URL; events aren't sent");
      return;
    case "rotate-secret": {
      const r = await request<{ secret: string }>(io, "POST", `${p}/webhook-secret`);
      io.out("events are signed with this new secret from now on; it's shown only this once:");
      io.out(r.body.secret);
      return;
    }
    default:
      throw new CliError("use irt webhooks show, set <url>, unset or rotate-secret");
  }
}

async function whoami(io: Io): Promise<void> {
  const r = await request<{ user: { login: string; name: string | null }; tenant: { name: string; suspended: boolean }; credits: number; admin: boolean }>(
    io,
    "GET",
    "/me",
  );
  const { user, tenant } = r.body;
  io.out(`logged in to ${apiBase(io)} as ${user.login}${user.name ? ` (${user.name})` : ""}${r.body.admin ? ", an IRT admin" : ""}`);
  io.out(`tenant ${tenant.name}${tenant.suspended ? " (suspended: its projects refuse connections)" : ""}`);
  io.out(`credits $${r.body.credits.toFixed(2)}`);
}

/** A build's room type as the builds API lists it. */
interface BuildType {
  schemaHash: string;
  native?: boolean;
  size?: string;
  maxPlayers?: number;
  retention?: string;
  lobby?: { minPlayers: number; maxPlayers: number; to: { type: string } };
}

/** One line per room type: whether it's native, its schema hash, and the settings it sets. */
function typeLines(types: Record<string, BuildType>): string[] {
  return Object.entries(types).map(([name, t]) => {
    const lobby = t.lobby && `lobby of ${t.lobby.minPlayers} to ${t.lobby.maxPlayers} players to ${t.lobby.to.type}`;
    const own = [t.size, t.maxPlayers === undefined ? undefined : `max ${t.maxPlayers} players`, t.retention === undefined ? undefined : `retention ${t.retention}`, lobby].filter(Boolean);
    return `  room type ${name}: ${t.native ? "native, " : ""}schema ${t.schemaHash}${own.length ? `, ${own.join(", ")}` : ""}`;
  });
}

interface BuildSummary {
  id: string;
  types: Record<string, BuildType>;
  settings: { rooms?: { buildUpdate?: string } } | null;
  createdAt: string;
  live: boolean;
  rolledBack?: { at: string; to: string; reason: string } | null;
}

interface ProjectSummary {
  slug: string;
  name: string;
  region: string;
  liveBuild: string | null;
  settings: { rooms: { buildUpdate: string } };
}

async function status(io: Io, p: string): Promise<void> {
  const project = (await request<ProjectSummary>(io, "GET", p)).body;
  io.out(`project ${project.slug} (${project.name}) in ${project.region}`);
  if (project.liveBuild) {
    const builds = (await request<{ builds: BuildSummary[] }>(io, "GET", `${p}/builds`)).body.builds;
    const live = builds.find((b) => b.id === project.liveBuild);
    io.out(`live build ${project.liveBuild}${live ? `, uploaded ${live.createdAt}` : ""}`);
    if (live) for (const line of typeLines(live.types)) io.out(line);
    // Newest first, so this is the latest rollback.
    const rolled = builds.find((b) => b.rolledBack);
    if (rolled?.rolledBack) {
      const r = rolled.rolledBack;
      io.out(`build ${rolled.id} crash-looped and was rolled back to build ${r.to} at ${r.at}: ${r.reason}`);
    }
  } else {
    io.out("no live build; deploy one with irt deploy");
  }
  let rooms = 0;
  let players = 0;
  for (let cursor: string | null = null; ; ) {
    const r: { body: { rooms: { players: number }[]; cursor?: string | null } } = await request(io, "GET", `${p}/rooms${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
    rooms += r.body.rooms.length;
    players += r.body.rooms.reduce((n, x) => n + x.players, 0);
    cursor = r.body.cursor ?? null;
    if (!cursor) break;
  }
  io.out(`${rooms} active ${rooms === 1 ? "room" : "rooms"}, ${players} ${players === 1 ? "player" : "players"}`);
}

async function usage(io: Io, p: string, flags: { from?: string; to?: string }): Promise<void> {
  const query = new URLSearchParams();
  for (const [name, value] of [["from", flags.from], ["to", flags.to]] as const) {
    if (value === undefined) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new CliError(`--${name} ${value} isn't a date; use YYYY-MM-DD, in UTC`);
    query.set(name, value);
  }
  const r = await request<{
    from: string;
    to: string;
    cost: number;
    days: { date: string; roomHours: Record<string, number>; connections: number; bytesIn: number; bytesOut: number; voiceMinutes: number; cost: number }[];
  }>(io, "GET", `${p}/usage${query.size ? `?${query}` : ""}`);
  for (const d of r.body.days) {
    const hours = Object.entries(d.roomHours).map(([size, h]) => `${size} ${h.toFixed(2)}h`);
    const traffic = `${d.connections} connections, ${mb(d.bytesIn + d.bytesOut)} MB`;
    const voice = d.voiceMinutes ? `, ${d.voiceMinutes} voice-minutes` : "";
    io.out(`${d.date}  ${[...hours, traffic].join(", ")}${voice}  $${d.cost.toFixed(2)}`);
  }
  if (r.body.days.length === 0) io.out("no usage");
  io.out(`total $${r.body.cost.toFixed(2)} from ${r.body.from} to ${r.body.to}`);
}

interface BuildStats {
  peakPlayers: number;
  peakRooms: number;
  reconnects: number;
  reportedByRooms: { errors: number; ticks: number; tickMsAvg: number | null; tickMsMax: number | null; tickLoad: number | null; tickLoadMax: number | null };
}

async function stats(io: Io, p: string, flags: { build?: string; from?: string; to?: string }): Promise<void> {
  const query = new URLSearchParams();
  if (flags.from !== undefined) query.set("from", flags.from);
  if (flags.to !== undefined) query.set("to", flags.to);
  const q = query.size ? `?${query}` : "";
  const line = (s: BuildStats) => {
    const r = s.reportedByRooms;
    const load = r.tickLoad === null ? "" : `, load ${Math.round(r.tickLoad * 100)}%, peak ${Math.round((r.tickLoadMax ?? 0) * 100)}%`;
    const tick = r.tickMsAvg === null ? "no ticks" : `${r.ticks} ticks, tick avg ${r.tickMsAvg.toFixed(2)} ms, max ${(r.tickMsMax ?? 0).toFixed(2)} ms${load}`;
    return `peak ${s.peakPlayers} players, ${s.peakRooms} rooms, ${s.reconnects} reconnects, ${r.errors} errors, ${tick}`;
  };
  if (flags.build) {
    const r = await request<{ from: string; to: string; minutes: (BuildStats & { minute: string })[] }>(io, "GET", `${p}/builds/${encodeURIComponent(flags.build)}/stats${q}`);
    for (const m of r.body.minutes) io.out(`${m.minute}  ${line(m)}`);
    if (r.body.minutes.length === 0) io.out(`no stats for build ${flags.build} from ${r.body.from} to ${r.body.to}`);
    return;
  }
  const r = await request<{ from: string; to: string; builds: (BuildStats & { build: string; live: boolean })[] }>(io, "GET", `${p}/stats${q}`);
  for (const b of r.body.builds) io.out(`build ${b.build}${b.live ? " (live)" : ""}  ${line(b)}`);
  if (r.body.builds.length === 0) io.out(`no stats from ${r.body.from} to ${r.body.to}`);
  io.out("tick cost is the room hosts' own measurement, per build; irt dev's inspector shows it per room and hook");
}

function mb(bytes: number): string {
  return (bytes / 1e6).toFixed(1);
}

async function rollback(io: Io, slug: string, target: string | undefined): Promise<void> {
  const p = `/projects/${encodeURIComponent(slug)}`;
  const project = (await request<ProjectSummary>(io, "GET", p)).body;
  // Newest first, and at most the last 100.
  const builds = (await request<{ builds: BuildSummary[] }>(io, "GET", `${p}/builds`)).body.builds;
  let build: BuildSummary | undefined;
  if (target) {
    if (target === project.liveBuild) throw new CliError(`build ${target} is already live`);
    build = builds.find((b) => b.id === target);
  } else {
    if (!project.liveBuild) throw new CliError(`${slug} has no live build to roll back from; deploy one with irt deploy`);
    const at = builds.findIndex((b) => b.id === project.liveBuild);
    build = at < 0 ? undefined : builds[at + 1];
    if (!build) throw new CliError(`${slug} has no build older than the live build ${project.liveBuild}; name one with irt rollback <build-id>`);
  }
  const id = build?.id ?? target!;
  const { schema } = await makeLive(io, p, id);
  io.out(`rolled ${slug} back to build ${id}; it's live, with its site and its declared settings`);
  if (build) for (const line of typeLines(build.types)) io.out(line);
  // The build's declared settings, buildUpdate among them, became the project's.
  const update = build?.settings?.rooms?.buildUpdate ?? project.settings.rooms.buildUpdate;
  const from = project.liveBuild ? `build ${project.liveBuild}` : "their build";
  io.out(
    update === "restart"
      ? `running rooms move from ${from} to build ${id} now: each hibernates and wakes on it, a few a second on each host, and its clients reconnect (rooms.buildUpdate is restart)`
      : `running rooms stay on ${from} until they next hibernate, then wake on build ${id} (rooms.buildUpdate is hibernate)`,
  );
  for (const line of schema) io.out(line);
}

async function restart(io: Io, p: string, room: string | undefined): Promise<void> {
  const r = await request<{ rooms: number }>(io, "POST", `${p}/restart`, { body: room ? { room } : {} });
  const n = r.body.rooms;
  io.out(
    room
      ? `restarting room ${room}: it hibernates and wakes on the live build, and its clients reconnect`
      : `restarting ${n} running ${n === 1 ? "room" : "rooms"}: each hibernates and wakes on the live build, a few a second on each host, and its clients reconnect`,
  );
}

