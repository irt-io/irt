import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { readProblem, ROOM_STATE_LIMITS, type RoomSize } from "@irtio/protocol";
import {
  apiBase,
  CliError,
  credentialsPath,
  forgetPendingLogin,
  forgetToken,
  type Io,
  loggedIn,
  projectUrl,
  readPendingLogin,
  request,
  requestText,
  savePendingLogin,
  saveToken,
  self,
  stream,
  Unreachable,
} from "./api.js";
import { physicsCommand } from "./bake.js";
import { buildProject, CONFIG, loadConfig, makeLive, projectRoot, SDK_VERSION, typecheck, voiceTypes, voiceWarning } from "./build.js";
import { dev, findDev, roomLabel } from "./dev.js";
import { isSlug } from "./config.js";
import { init } from "./init.js";
import { migrate } from "./migrate.js";
import { simulateCommand } from "./simulate.js";
import { skill } from "./skill.js";

export const USAGE = `usage: irt <command> [options]

  help [command]            every command's usage, or one command's, as --help after it prints
  --version, -v             the CLI's version

  login [--no-wait | --finish]
                            sign in with the device flow and save a token; the code lasts 10
                            minutes and login waits for its approval, or with --no-wait prints
                            it and exits, for a coding agent, and --finish completes that login
  logout                    forget the saved token
  init [dir] [--template physics]
                            scaffold a project in dir (default: the current directory),
                            for the --project slug or one named after dir; --template physics
                            starts from Rapier 2D bodies with a predicted character
  dev [--port 7350] [--no-watch] [--reset]
                            run the room host and site locally, restarting on changes;
                            --no-watch leaves changes for the next start, and --reset
                            deletes every local room first, keeping player data and global
                            and player collections
  simulate [--players 8] [--ticks <n> | --seconds <n>] [--seed <n>] [--script irt.sim.ts]
           [--behaviour walk,chat,idle] [--rtt <ms>] [--jitter <ms>] [--loss <0-1>] [--drops <n>]
           [--cheaters <n>] [--max-tick-bytes <n>] [--trace .irt/simulate/trace.jsonl] [--type <room type>]
           [--room <id>] [--join-code]
                            run the room locally with simulated players, check invariants each
                            tick and write a trace; exits 1 when an invariant fails; --type
                            picks the room type, default the type named default; --room gives
                            the room's ID, default sim, and --join-code creates it with a join code
  build [--out .irt/build] [--no-typecheck]
                            typecheck with the project's tsconfig.json, then bundle each room
                            type and the site into a build tarball
  deploy [--no-live] [--no-typecheck]
                            build, upload, and make the build live
  logs [--follow] [--since <10m|2h|1d|time>] [--room <id>] [--level <debug|info|warn|error>]
                            each line shows its room, and its type when that isn't default, and
                            its level; --since takes a duration back from now or an ISO 8601
                            time; --level keeps that level and those above it
  rooms list [--public] [--all] | show <id> | profile <id> [--record | --stop] | create [id] [--type <room type>] [--public] [--join-code] [--retention <value>] | delete <id> | send <id> <json> | fetch <id> <path> [--method <method>] [--data <body>] [--local | --remote]
                            list shows active rooms only; --all adds hibernated ones; send
                            sends a lobby or party a message; fetch sends room code's fetch a
                            request and prints its response; show includes the room's alarms
                            under irt dev; profile --record records under irt dev until Ctrl-C,
                            then prints each phase over the whole recording, and --stop stops
                            one started elsewhere and prints it; while irt dev runs
                            in the project, the rooms are its rooms, and create and delete refuse;
                            --remote picks the deployed project's, --local irt dev's
  secrets list | set <name> <value> | unset <name>
  bans list | add <player> [--reason <text>] [--for <30m|12h|7d>] | remove <player>
  leaderboards top <name> [--period <all|day|week|month>] [--limit <n>] | delete <name> <player>
                            top prints a board's best scores with their player IDs; delete removes
                            a player's score from every period, such as one a test left
  projects list | create <slug> [name] | delete <slug> --yes
  api-keys list | create <name> | delete <id>
  signing-keys list | create | delete <id>
  webhooks show | set <url> | unset | rotate-secret
                            the project's webhook URL, and a new signing secret for it
  whoami                    show who the saved login or IRT_TOKEN acts as
  status                    show the project, its live build and its active rooms
  settings                  show the project's settings as they are now, one per line
  usage [--from <date>] [--to <date>]
                            room-hours, traffic, build-minutes and cost by day (default: the
                            last 30 days)
  builds [logs <id>]        list the build jobs of the project's linked GitHub repository, newest
                            first, or print a job's log, following it while the job runs
  stats [--build <id>] [--from <time>] [--to <time>]
                            each build's players, rooms, errors and tick cost (default: the
                            last 24 hours), or one build's by minute (default: the last hour)
  migrate create <name> [--type <room type>] [--against <room ID | file>]
                            compare the room type's schema here with the live build's and print
                            the next migration step, with the changes it needs, for defineRoom;
                            --against compares with a room's room state under irt dev, or a
                            saved state's file, without a login
  physics bake <file.glb> [--out <file.bin>] [--simplify <metres>]
                            write a 3D level's collision mesh, and its empty nodes as named
                            points, to a .bin file (default: beside it) for trimesh() in
                            @irtio/physics/rapier3d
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
  const at = /^[a-z]/.test(command) ? lines.findIndex((l) => l === `  ${command}` || l.startsWith(`  ${command} `)) : -1;
  if (at < 0) return undefined;
  let end = at + 1;
  while (end < lines.length && /^ {6,}\S/.test(lines[end]!) && !lines[end]!.startsWith("  --")) end++;
  const common = lines.slice(lines.findIndex((l) => l.startsWith("  --project")));
  return [`usage: irt ${lines[at]!.trim()}`, ...lines.slice(at + 1, end), "", ...common].join("\n");
}

const OPTIONS = {
  project: { type: "string" },
  template: { type: "string" },
  port: { type: "string" },
  out: { type: "string" },
  since: { type: "string" },
  room: { type: "string" },
  level: { type: "string" },
  follow: { type: "boolean" },
  public: { type: "boolean" },
  all: { type: "boolean" },
  "join-code": { type: "boolean" },
  retention: { type: "string" },
  type: { type: "string" },
  "no-live": { type: "boolean" },
  "no-typecheck": { type: "boolean" },
  "no-watch": { type: "boolean" },
  reset: { type: "boolean" },
  "allow-writes": { type: "boolean" },
  "no-wait": { type: "boolean" },
  finish: { type: "boolean" },
  from: { type: "string" },
  to: { type: "string" },
  build: { type: "string" },
  yes: { type: "boolean" },
  reason: { type: "string" },
  for: { type: "string" },
  method: { type: "string" },
  data: { type: "string" },
  simplify: { type: "string" },
  local: { type: "boolean" },
  remote: { type: "boolean" },
  against: { type: "string" },
  record: { type: "boolean" },
  stop: { type: "boolean" },
  period: { type: "string" },
  limit: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

/** Runs the CLI and returns its exit code. Errors print as one line on stderr. */
export async function run(argv: string[], io: Io): Promise<number> {
  try {
    await dispatch(argv, io);
    return 0;
  } catch (e) {
    const message = e instanceof CliError ? e.message.replaceAll("`irt ", `\`${self(io)} `) : `unexpected error: ${(e as Error).message ?? String(e)}`;
    io.err(`irt: ${message}`);
    return 1;
  }
}

async function dispatch(argv: string[], io: Io): Promise<void> {
  const [command, ...rest] = argv;
  if (command === "--version" || command === "-v") {
    io.out(SDK_VERSION);
    return;
  }
  if (command === "help" && rest[0] && !["help", "--help", "-h"].includes(rest[0])) {
    const help = usageOf(rest[0]);
    if (!help) throw new CliError(`unknown command ${rest[0]}; see \`irt help\``);
    io.out(help.replace(/^usage: irt /, `usage: ${self(io)} `));
    return;
  }
  if (!command || command === "help" || command === "--help" || command === "-h") {
    io.out(USAGE.replace(/^usage: irt /, `usage: ${self(io)} `));
    return;
  }
  // skill and simulate parse their own options, so their --help is answered here.
  if ((command === "skill" || command === "simulate") && rest.some((a) => a === "--help" || a === "-h")) {
    io.out(usageOf(command)!.replace(/^usage: irt /, `usage: ${self(io)} `));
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
    io.out(help.replace(/^usage: irt /, `usage: ${self(io)} `));
    return;
  }
  const project = async () => {
    if (flags.project) return flags.project;
    return (await loadConfig(io.cwd)).config.project;
  };
  const p = async () => `/projects/${encodeURIComponent(await project())}`;
  if (flags.project !== undefined && !isSlug(flags.project)) {
    throw new CliError(`--project ${flags.project} isn't a project slug; use 3 to 40 characters of a-z, 0-9 and -, starting with a letter`);
  }
  if ((flags.local || flags.remote) && command !== "rooms") throw new CliError("--local and --remote are for irt rooms");
  if (flags.against !== undefined && command !== "migrate") throw new CliError("--against is for irt migrate create");
  if ((flags.record || flags.stop) && (command !== "rooms" || args[0] !== "profile")) throw new CliError("--record and --stop are for irt rooms profile");
  if (flags.record && flags.stop) throw new CliError("use --record or --stop, not both");

  switch (command) {
    case "login":
      return login(io, { noWait: flags["no-wait"], finish: flags.finish });
    case "logout":
      io.out(forgetToken(io) ? "logged out" : "not logged in");
      return;
    case "init": {
      const root = resolve(io.cwd, args[0] ?? ".");
      const r = init(root, flags.project, flags.template, io.env.IRT_ROOMS_URL);
      io.out(`created ${r.root} for the project ${r.slug}`);
      io.out(
        flags.project
          ? "the slug is `project` in irt.config.ts"
          : "the slug comes from the directory's name; to change it, edit `project` in irt.config.ts or run irt init with --project <slug>",
      );
      const cd = root === resolve(io.cwd) ? "" : `cd ${args[0]}, `;
      io.out(`next: ${cd}npm install, then npx @irtio/cli dev`);
      const exists = await projectExists(io, r.slug);
      const before =
        exists === true
          ? ""
          : exists === false
            ? `npx @irtio/cli projects create ${r.slug}, then `
            : `npx @irtio/cli login, npx @irtio/cli projects create ${r.slug} if it doesn't exist yet, then `;
      io.out(`to deploy: ${before}npx @irtio/cli deploy`);
      return;
    }
    case "dev": {
      const { root, config } = await loadConfig(io.cwd);
      const port = flags.port === undefined ? 7350 : Number(flags.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new CliError(`--port ${flags.port} isn't a port number`);
      const server = await dev(io, root, config, port, !flags["no-watch"], flags.reset === true);
      // With IRT_HOSTNAME set to every interface, the address it listens on isn't one to open, and the inspector answers only on localhost.
      const local = server.url.replace(/\/\/(0\.0\.0\.0|\[::\])(?=:)/, "//localhost");
      const changes = flags["no-watch"] ? "picking up changes only when it starts (--no-watch)" : "watching for changes";
      io.out(`irt dev: ${local} serves ${config.site ? "the site and room host" : "the room host"}; ${changes}`);
      io.out(`irt dev: the project URL is ${server.project}; the game's room URLs go under it`);
      io.out(`irt dev: inspect rooms at ${local}/v1/dev/`);
      if (server.signingKey) io.out(`irt dev: sign player tokens with the dev signing key ${server.signingKey}, or set IRT_SIGNING_KEYS`);
      // SIGTERM and SIGHUP too, or the room host outlives irt dev and keeps the port.
      await new Promise<void>((done) => {
        let stopping = false;
        let parentGone: ReturnType<typeof setInterval> | undefined;
        const stop = () => {
          if (stopping) return;
          stopping = true;
          clearInterval(parentGone);
          void server.close().then(done);
        };
        for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, stop);
        // Windows sends no signal when the process that started irt dev is killed, as a coding
        // agent's tool or npx often is, so irt dev would keep running and keep the port.
        if (process.platform === "win32") {
          const parent = process.ppid;
          parentGone = setInterval(() => {
            try {
              process.kill(parent, 0);
            } catch {
              stop();
            }
          }, 2000);
        }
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
        allow: [404],
      });
      if (up.status === 404) {
        throw new CliError(
          `there's no project ${slug} in your account; create it with \`irt projects create ${slug}\`, or run \`irt projects list\` and set \`project\` in irt.config.ts to one of yours`,
        );
      }
      if (flags["no-live"]) {
        io.out(`uploaded build ${up.body.id}; make it live with the dashboard or \`${self(io)} deploy\``);
        return;
      }
      const rolled = await rolledBackTo(io, `/projects/${encodeURIComponent(slug)}`);
      const live = await makeLive(io, `/projects/${encodeURIComponent(slug)}`, up.body.id, true);
      io.out(`deployed build ${up.body.id} to ${slug}; it's live`);
      if (rolled) io.out(`${rolled.line}; this deploy replaces build ${rolled.to}`);
      for (const line of live.schema) io.out(line);
      io.out(await runningRooms(io, `/projects/${encodeURIComponent(slug)}`, up.body.id));
      // A control server from before siteUrl serves sites only on irt-serve.com.
      const site = live.siteUrl === undefined && r.files.some((f) => f.startsWith("site/")) ? `https://${slug}.irt-serve.com` : live.siteUrl;
      if (site) io.out(`  site:    ${site}`);
      io.out(`  project: ${projectUrl(io, slug)}, which room URLs go under`);
      const voice = voiceTypes(Object.fromEntries(Object.entries(r.types).flatMap(([name, t]) => ("entry" in t && t.entry ? [[name, join(root, ".irt", "build", "stage", "room", t.entry)]] : []))));
      // Without the setting in irt.config.ts, the project's own, from the dashboard, holds.
      let enabled = config.settings?.voice?.enabled;
      if (enabled === undefined && voice.length > 0) {
        enabled = (await request<{ settings?: { voice?: { enabled?: boolean } } }>(io, "GET", `/projects/${encodeURIComponent(slug)}`)).body.settings?.voice?.enabled;
      }
      const warning = voiceWarning(enabled === true, voice);
      if (warning) io.err(warning);
      return;
    }
    case "logs": {
      const rolled = await rolledBackTo(io, await p());
      if (rolled) io.out(`${rolled.line}; build ${rolled.to} and its site are live until the next deploy`);
      const query = new URLSearchParams();
      if (flags.since) query.set("since", logsSince(flags.since));
      if (flags.room) query.set("room", flags.room);
      if (flags.level !== undefined) {
        if (!LOG_LEVELS.includes(flags.level)) throw new CliError(`--level ${flags.level} isn't a level; use debug, info, warn or error`);
        query.set("level", flags.level);
      }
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
          `no log lines${flags.room ? ` from room ${flags.room}` : ""}${flags.level ? ` at ${flags.level} or above` : ""}${flags.since ? ` since ${flags.since}` : ""}: logs hold what room code prints and the errors of rooms and room hosts, so quiet rooms write none`,
        );
      }
      return;
    }
    case "rooms":
      return rooms(io, args, flags);
    case "secrets":
      return secrets(io, await p(), args);
    case "bans":
      return bans(io, await p(), args, flags);
    case "leaderboards":
      return leaderboards(io, await p(), args, flags);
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
    case "settings": {
      const r = await request<{ settings: Record<string, unknown> }>(io, "GET", await p());
      for (const line of settingLines(r.body.settings)) {
        // The project's is only the default; `irt status` lists the types that set their own.
        io.out(line.startsWith("rooms.retention  ") ? `${line}  (a room type's own retention wins; see ${self(io)} status)` : line);
      }
      return;
    }
    case "usage":
      return usage(io, await p(), flags);
    case "stats":
      return stats(io, await p(), flags);
    case "builds":
      return buildJobs(io, await p(), args);
    case "migrate":
      return migrate(io, flags.project, args, flags.type, flags.against);
    case "physics":
      return physicsCommand(io, args, flags);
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

/** The levels of log lines, lowest first. */
const LOG_LEVELS = ["debug", "info", "warn", "error"];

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
    const { at, room, roomType, stream: s, level, line: text } = l as Record<string, unknown>;
    // A line from before levels shows its stream instead.
    const tag = typeof level === "string" ? level : s;
    if (typeof text === "string") return [at, typeof room === "string" ? roomLabel(room, roomType) : "-", tag, text].filter((x) => x !== undefined && x !== "").join(" ");
  }
  return JSON.stringify(l);
}

// A time as the local hours and minutes, such as 14:05.
function clock(ms: number): string {
  return new Date(ms).toTimeString().slice(0, 5);
}

async function login(io: Io, mode: { noWait?: boolean; finish?: boolean }): Promise<void> {
  if (mode.noWait && mode.finish) throw new CliError("--no-wait starts a login and --finish completes it; use one");
  if (mode.finish) return finishLogin(io);
  const start = await request<{ deviceCode: string; userCode: string; verificationUrl: string; expiresIn: number; interval: number }>(io, "POST", "/auth/device", {
    auth: false,
  });
  const d = start.body;
  const page = new URL(d.verificationUrl);
  page.searchParams.set("code", d.userCode);
  const expiresAt = Date.now() + d.expiresIn * 1000;
  const minutes = Math.max(1, Math.round(d.expiresIn / 60));
  const expiry = `the code expires in ${minutes} minute${minutes === 1 ? "" : "s"}, at ${clock(expiresAt)}`;
  io.out(`open ${page.href} and approve the code ${d.userCode}`);
  if (mode.noWait) {
    savePendingLogin(io, { api: apiBase(io), deviceCode: d.deviceCode, userCode: d.userCode, page: page.href, expiresAt });
    io.out(`${expiry}; once it's approved, run \`${self(io)} login --finish\``);
    return;
  }
  io.out(`${expiry}; keep this command running until it's approved`);
  while (Date.now() < expiresAt) {
    await new Promise((r) => setTimeout(r, Math.max(0, d.interval) * 1000));
    const polled = await pollLogin(io, d.deviceCode);
    if (polled === "pending") continue;
    if (polled === "expired") break;
    return keepToken(io, polled.token);
  }
  throw new CliError(`the code ${d.userCode} expired at ${clock(expiresAt)} before it was approved; run \`irt login\` again`);
}

async function finishLogin(io: Io): Promise<void> {
  const pending = readPendingLogin(io);
  if (!pending) throw new CliError("no login is waiting to finish; start one with `irt login --no-wait`");
  if (pending.api !== apiBase(io)) {
    throw new CliError(`the waiting login is for ${pending.api}; set IRT_API_URL to it, or start another with \`irt login --no-wait\``);
  }
  const polled = await pollLogin(io, pending.deviceCode);
  if (polled === "pending") {
    throw new CliError(
      `the code ${pending.userCode} isn't approved yet; open ${pending.page} to approve it by ${clock(pending.expiresAt)}, then run \`irt login --finish\` again`,
    );
  }
  forgetPendingLogin(io);
  if (polled === "expired") {
    throw new CliError(`the code ${pending.userCode} expired at ${clock(pending.expiresAt)} or was used already; start another with \`irt login --no-wait\``);
  }
  await keepToken(io, polled.token);
}

async function pollLogin(io: Io, deviceCode: string): Promise<{ token: string } | "pending" | "expired"> {
  const r = await request<{ token?: string }>(io, "POST", "/auth/device/token", {
    auth: false,
    body: { deviceCode },
    allow: [400],
  });
  if (r.status === 200 && r.body.token) return { token: r.body.token };
  return readProblem(r.body).code === "pending" ? "pending" : "expired";
}

async function keepToken(io: Io, token: string): Promise<void> {
  saveToken(io, token);
  // The token is saved either way; only the account's name in the line needs this answer.
  const me = await request<{ user: { login: string } }>(io, "GET", "/me", { token }).catch(() => undefined);
  io.out(`logged in to ${apiBase(io)}${me ? ` as ${me.body.user.login}` : ""}; token saved in ${credentialsPath(io)}`);
  if (io.env.IRT_TOKEN) io.out("IRT_TOKEN is set, and commands use it in place of this login until it's unset");
}

/**
 * Where `irt rooms` sends its calls: to the irt dev running in the project, saying so on stderr,
 * unless `--remote`, or a `--project` other than irt dev's, picks the deployed project. When
 * .irt/dev names an irt dev that doesn't answer, it refuses while that process lives, and else
 * says it goes to the deployed project.
 */
async function roomsTarget(io: Io, flags: { project?: string; local?: boolean; remote?: boolean }): Promise<{ slug: string; base?: string }> {
  if (flags.local && flags.remote) throw new CliError("use --local or --remote, not both");
  const root = flags.remote ? undefined : projectRoot(io.cwd);
  const found = root === undefined ? undefined : await findDev(root);
  if (found?.running) {
    const served = found.project ?? (await loadConfig(root!)).config.project;
    if (flags.project === undefined || flags.project === served) {
      if (!flags.local) io.err(`using irt dev on :${new URL(found.url).port} (--remote for the deployed project)`);
      return { slug: served, base: `${found.url}/v1` };
    }
    if (flags.local) throw new CliError(`irt dev serves the project ${served}, not ${flags.project}`);
    io.err(`irt dev serves ${served}; using the deployed project ${flags.project}`);
  } else if (flags.local) {
    throw new CliError("irt dev isn't running in this project; start it with `irt dev`, or leave out --local for the deployed project");
  } else if (found?.pid !== undefined) {
    throw new CliError(`irt dev (pid ${found.pid}) isn't answering at ${found.url}; try again, or add --remote for the deployed project`);
  } else if (found) {
    io.err("irt dev isn't running; using the deployed project");
  }
  if (!loggedIn(io)) throw new CliError("not logged in: run `irt login`, or start `irt dev` to use local rooms");
  return { slug: flags.project ?? (await loadConfig(io.cwd)).config.project };
}

/** Whether the project exists and has never had a live build, so has no rooms. */
async function neverDeployed(io: Io, p: string): Promise<boolean> {
  const r = await request<ProjectSummary>(io, "GET", p, { allow: [403, 404] });
  return r.status === 200 && r.body.liveBuild === null;
}

async function rooms(
  io: Io,
  args: string[],
  flags: { project?: string; local?: boolean; remote?: boolean; public?: boolean; all?: boolean; "join-code"?: boolean; retention?: string; type?: string; method?: string; data?: string; record?: boolean; stop?: boolean },
): Promise<void> {
  const [sub] = args;
  if (!["list", "show", "profile", "create", "delete", "send", "fetch"].includes(sub ?? "")) throw new CliError(`use \`${usageOf("rooms")!.split("\n")[0]!.replace(/^usage: /, "")}\``);
  const { slug, base } = await roomsTarget(io, flags);
  if (base !== undefined && sub === "create") {
    throw new CliError("irt dev creates a room when a client first connects to it, not with irt rooms create; add --remote to create one in the deployed project");
  }
  if (base !== undefined && sub === "delete") throw new CliError("irt dev doesn't delete rooms; add --remote to delete one in the deployed project");
  if (base === undefined && (flags.record || flags.stop)) {
    throw new CliError(`the deployed project doesn't record profiles: --${flags.record ? "record" : "stop"} works under irt dev; irt rooms profile <id> without it shows a deployed room's last second`);
  }
  const p = `/projects/${encodeURIComponent(slug)}`;
  try {
    await roomCommand(io, slug, base, args, flags);
  } catch (e) {
    if (base !== undefined && e instanceof Unreachable) throw new CliError(`${e.message}, or add --remote for the deployed project`);
    if (base === undefined && sub !== "create" && e instanceof CliError && e.status === 404 && (await neverDeployed(io, p))) throw new CliError(noRooms(slug));
    throw e;
  }
}

function noRooms(slug: string, irt = "irt"): string {
  return `${slug} has never been deployed, so it has no rooms; deploy it with \`${irt} deploy\`, or start \`${irt} dev\` to use local rooms`;
}

/** Runs an `irt rooms` command against the control server, or with `base` against irt dev. */
async function roomCommand(
  io: Io,
  slug: string,
  base: string | undefined,
  args: string[],
  flags: { public?: boolean; all?: boolean; "join-code"?: boolean; retention?: string; type?: string; method?: string; data?: string; record?: boolean; stop?: boolean },
): Promise<void> {
  const [sub, id, json] = args;
  const p = `/projects/${encodeURIComponent(slug)}`;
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
        const r: { body: { rooms: RoomLine[]; cursor?: string | null } } = await request(
          io,
          "GET",
          `${p}/rooms${query.size ? `?${query}` : ""}`,
          { base },
        );
        for (const x of r.body.rooms) io.out(`${roomLine(x)}${x.type ? `  type ${x.type}` : ""}`);
        listed += r.body.rooms.length;
        cursor = r.body.cursor ?? null;
        if (!cursor) break;
      }
      if (listed === 0 && base === undefined && (await neverDeployed(io, p))) {
        io.out(noRooms(slug, self(io)));
        return;
      }
      if (listed === 0) io.out(flags.all ? "no rooms" : `no active rooms; ${self(io)} rooms list --all includes hibernated ones`);
      return;
    }
    case "show": {
      const r = await request<RoomInfo>(io, "GET", room(id), { base });
      const x = r.body;
      io.out(roomLine(x));
      io.out(`${x.type ? `type ${x.type}, ` : ""}build ${x.build ?? "none yet"}, ${x.size}, ${x.public ? "public" : "not public"}${x.joinCode ? `, join code ${x.joinCode}` : ""}`);
      const kept = keptLine(x);
      if (kept) io.out(kept);
      io.out(roomStateLine(x));
      if (x.alarms !== undefined) printAlarms(io, x.alarms);
      if (base !== undefined) return;
      // The host daemon names the room in a room's crash, as "room <id> stopped: <reason>".
      const crashed = await liveCrashes(io, p);
      if (crashed?.lastCrash?.message.startsWith(`room ${x.id} stopped`)) {
        io.out(`this room is failing: the live build's ${crashLine(crashed.lastCrash)}; see ${self(io)} logs --room ${x.id}`);
      }
      if (x.status === "active") {
        const profile = await request<RoomProfile>(io, "GET", `${room(id)}/profile`, { allow: [200, 404, 409, 502, 503] });
        const line = profile.status === 200 ? roomTicksLine(profile.body) : undefined;
        if (line) io.out(line);
      }
      return;
    }
    case "profile": {
      // Recording is irt dev's own, so it's under /v1/dev, beside the inspector, not the HTTP API's routes.
      const recording = () => `${room(id).replace(/^\/projects\/([^/]+)\/rooms/, "/dev/rooms/$1")}/profile/recording`;
      if (flags.record) return recordProfile(io, recording(), base!);
      if (flags.stop) return stopRecording(io, recording(), base!);
      const r = await request<RoomProfile>(io, "GET", `${room(id)}/profile`, { base });
      const ticks = roomTicksLine(r.body);
      if (ticks) io.out(ticks);
      const phases = Object.entries(r.body.profile);
      if (phases.length === 0) io.out(`no ticks in the last window; the room's profile covers the second before its last stats frame`);
      else {
        io.out(`last ${r.body.window} ms, in milliseconds:`);
        for (const [phase, s] of phases) io.out(`${phase.padEnd(14)} ${String(s.count).padStart(5)} × p50 ${s.p50}  p95 ${s.p95}  max ${s.max}`);
      }
      printHooks(io, r.body.hooks);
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
      const r = await request(io, "POST", `${room(id)}/messages`, { body: { message }, base });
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
      const r = await requestText(io, method, `${room(id)}/fetch${path}`, data === undefined ? undefined : { data: new TextEncoder().encode(data), type }, base);
      if (r.status >= 400) throw new CliError(`${method} ${path} failed with ${r.status}: ${r.text.slice(0, 500)}`, r.status);
      if (r.text !== "") io.out(r.text);
      return;
    }
  }
}

interface PhaseSummary {
  count: number;
  total: number;
  p50: number;
  p95: number;
  max: number;
}

/** How often a recording in progress is checked, which also keeps the process waiting for Ctrl-C. */
const RECORDING_CHECK = 2000;

interface Recording {
  startedAt: string;
  duration: number;
  profile: Record<string, PhaseSummary>;
  hooks: Record<string, number>;
}

/**
 * Starts recording a room's profile under irt dev, waits for Ctrl-C, then stops it and prints
 * each phase over the whole recording. Fails when the recording ends without being stopped, as
 * when irt dev's room host restarts.
 */
async function recordProfile(io: Io, path: string, base: string): Promise<void> {
  const started = await request<{ startedAt: string }>(io, "POST", path, { base });
  io.err(`recording since ${started.body.startedAt}; press Ctrl-C to stop and print the profile`);
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  let stopping = false;
  let wake = () => {};
  // Held until the profile is printed, so a second Ctrl-C while it's fetched doesn't lose it.
  const onSignal = () => {
    if (stopping) return io.err("stopping…");
    stopping = true;
    wake();
  };
  for (const signal of signals) process.on(signal, onSignal);
  try {
    while (!stopping) {
      await new Promise<void>((done) => {
        const timer = setTimeout(done, RECORDING_CHECK);
        wake = () => {
          clearTimeout(timer);
          done();
        };
      });
      if (!stopping && (await request(io, "GET", path, { base, allow: [409] })).status === 409) throw recordingGone();
    }
    const r = await request<Recording>(io, "DELETE", path, { base, allow: [409] });
    if (r.status === 409) throw recordingGone();
    printRecording(io, r.body);
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
  }
}

function recordingGone(): CliError {
  return new CliError("the recording ended before it was stopped: irt dev's room host restarted, as it does after a change to room code, or the inspector stopped it");
}

/** Stops a room's recording under irt dev, wherever it was started, and prints it. */
async function stopRecording(io: Io, path: string, base: string): Promise<void> {
  printRecording(io, (await request<Recording>(io, "DELETE", path, { base })).body);
}

function printRecording(io: Io, r: Recording): void {
  const phases = Object.entries(r.profile);
  io.out(`recorded ${(r.duration / 1000).toFixed(1)} s from ${r.startedAt}${phases.length ? ", in milliseconds:" : "; nothing ran in it"}`);
  for (const [phase, s] of phases) io.out(`${phase.padEnd(14)} ${String(s.count).padStart(7)} × p50 ${s.p50}  p95 ${s.p95}  max ${s.max}  total ${s.total}`);
  printHooks(io, r.hooks);
}

/** The lifecycle hooks' last durations, which the deployed API leaves out. */
function printHooks(io: Io, hooks: Record<string, number> | undefined): void {
  const ran = Object.entries(hooks ?? {});
  if (ran.length > 0) io.out(`last runs: ${ran.map(([hook, ms]) => `${hook} ${ms} ms`).join(", ")}`);
}

function printAlarms(io: Io, alarms: { name: string; at: string }[] | null): void {
  if (alarms === null) return io.out("alarms: the room state doesn't decode, so they can't be read");
  if (alarms.length === 0) return io.out("alarms: none set");
  const due = (at: string) => {
    const s = Math.round((Date.parse(at) - Date.now()) / 1000);
    const abs = Math.abs(s);
    const [d, h, m] = [Math.floor(abs / 86400), Math.floor((abs % 86400) / 3600), Math.floor((abs % 3600) / 60)];
    const length = d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : m ? `${m}m ${abs % 60}s` : `${abs}s`;
    return s >= 0 ? `in ${length}` : `${length} ago`;
  };
  io.out(`alarms: ${alarms.length}, the next ${due(alarms[0]!.at)}`);
  const width = Math.max(...alarms.map((a) => (a.name || "(unnamed)").length));
  for (const a of alarms) io.out(`  ${(a.name || "(unnamed)").padEnd(width)}  ${a.at}  ${due(a.at)}`);
}

/** A room as both the list and a read give it; `type` is missing from a hibernated room in the list. */
interface RoomLine {
  id: string;
  type?: string;
  status: string;
  players: number;
}

/** A sleeping room is hibernated, and its players are the connections held for it. */
function roomLine(x: RoomLine): string {
  return `${x.id}  ${x.status}  ${x.players} players${x.status === "hibernated" && x.players > 0 ? " held" : ""}`;
}

interface RoomInfo extends RoomLine {
  build: string | null;
  size: RoomSize | "small";
  public: boolean;
  joinCode: string | null;
  stateBytes?: number | null;
  /** `null` when only the room's size caps its connections. */
  maxPlayers?: number | null;
  /** The retention the room is kept for: its own, else its type's in the live build, else the project's. */
  retention?: string | null;
  /** Every alarm, earliest first, which irt dev gives and the deployed API leaves out. */
  alarms?: { name: string; at: string }[] | null;
  /** The part of `stateBytes` the room state limit counts; the rest is changes saved since. */
  stateBaseBytes?: number | null;
}

/** The room's connection cap, fixed when it was created, and its retention, as far as the API gives them. */
function keptLine(x: RoomInfo): string | undefined {
  const parts = [];
  if (x.maxPlayers === null) parts.push(`no maxPlayers: only the ${x.size} size's connection limit caps it`);
  else if (x.maxPlayers !== undefined) parts.push(`maxPlayers ${x.maxPlayers}, fixed when the room was created`);
  if (x.retention) parts.push(`retention ${x.retention}`);
  return parts.length > 0 ? parts.join("; ") : undefined;
}

function roomStateLine(x: RoomInfo): string {
  if (x.stateBytes == null) return "room state: none saved yet";
  const limit = `a ${x.size} room's limit is ${ROOM_STATE_LIMITS[x.size] / (1024 * 1024)} MB`;
  if (x.stateBaseBytes == null) return `room state: ${sizeOf(x.stateBytes)} as last saved; ${limit}`;
  const changes = x.stateBytes - x.stateBaseBytes;
  return `room state: ${sizeOf(x.stateBaseBytes)} as last saved; ${limit}${changes > 1024 ? `. The save also holds ${sizeOf(changes)} of changes since, which the limit doesn't count` : ""}`;
}

interface RoomProfile {
  window: number;
  /** From room hosts since rooms' CPU time was reported; older ones leave them out. */
  tickRate?: number;
  cpu?: number;
  profile: Record<string, PhaseSummary>;
  hooks?: Record<string, number>;
}

/** The ticks a second a room ran against its tick rate, and its CPU time, in its last stats window. */
function roomTicksLine(x: RoomProfile): string | undefined {
  if (x.tickRate === undefined || x.window <= 0) return undefined;
  const seconds = x.window / 1000;
  const ran = (x.profile.tick?.count ?? 0) / seconds;
  const cpu = x.cpu === undefined ? "" : `, using ${Math.round(x.cpu / x.window / 0.01)}% of a core`;
  return `ticks: ran ${ran.toFixed(1)} of its ${x.tickRate} a second in the last ${seconds.toFixed(1)} s${cpu}${ran < x.tickRate * 0.9 ? "; under its rate, its game runs slow" : ""}`;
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

/** `--since` as the time the control server takes: a length back from now, or a time. */
function logsSince(s: string): string {
  const at = /^[1-9][0-9]*[mhd]$/.test(s) ? new Date(Date.now() - banLength(s)) : new Date(s);
  if (!Number.isNaN(at.getTime())) return at.toISOString();
  throw new CliError(`--since ${s} isn't a length or a time; use 10m, 2h, 1d or an ISO 8601 time such as 2026-11-11T21:00:00Z`);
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

/** A data operation run as the server, as `POST /projects/{p}/data` answers it. */
async function data<T>(io: Io, p: string, op: Record<string, unknown>): Promise<T> {
  return (await request<{ result: T }>(io, "POST", `${p}/data`, { body: op })).body.result;
}

async function leaderboards(io: Io, p: string, args: string[], flags: { period?: string; limit?: string }): Promise<void> {
  const [sub, name, player] = args;
  if (!name || (sub !== "top" && sub !== "delete")) throw new CliError("use irt leaderboards top <name> [--period <period>] [--limit <n>] or delete <name> <player>");
  if (sub === "top") {
    const limit = flags.limit === undefined ? 20 : Number(flags.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new CliError(`--limit ${flags.limit} isn't a number from 1 to 100`);
    const page = await data<{ entries: { rank: number; player: string; score: number; meta?: Record<string, unknown> | null }[] }>(io, p, {
      op: "board.top",
      collection: name,
      period: flags.period ?? "all",
      limit,
    });
    if (page.entries.length === 0) io.out(`no scores on ${name}${flags.period ? ` for ${flags.period}` : ""}`);
    for (const e of page.entries) io.out([e.rank, e.player, e.score, e.meta && Object.keys(e.meta).length > 0 ? JSON.stringify(e.meta) : ""].filter((x) => x !== "").join("  "));
    return;
  }
  if (!player) throw new CliError("irt leaderboards delete needs a board's name and a player ID, as top prints it");
  const r = await data<{ deleted: boolean }>(io, p, { op: "entry.delete", collection: name, id: player });
  io.out(r.deleted ? `deleted ${player}'s score from ${name}, in every period` : `${player} has no score on ${name}`);
}

async function projects(io: Io, args: string[], flags: { yes?: boolean }): Promise<void> {
  const [sub, slug, name] = args;
  switch (sub) {
    case "list": {
      const r = await request<{ projects: { slug: string; name: string }[] }>(io, "GET", "/projects");
      if (r.body.projects.length === 0) {
        io.out(`no projects; create one with ${self(io)} projects create <slug>`);
        return;
      }
      const width = Math.max("slug".length, ...r.body.projects.map((x) => x.slug.length));
      io.out(`${"slug".padEnd(width)}  name`);
      for (const x of r.body.projects) io.out(`${x.slug.padEnd(width)}  ${x.name}`);
      return;
    }
    case "create": {
      if (!slug) throw new CliError("use irt projects create <slug> [name]");
      const r = await request(io, "POST", "/projects", { body: { slug, name: name ?? slug }, allow: [422] });
      if (r.status === 422) {
        const { code, detail } = readProblem(r.body);
        if (code !== "limit") throw new CliError(`POST /projects failed with 422: ${detail}`);
        throw new CliError(`${detail}; \`irt projects list\` shows yours, and \`irt projects delete <slug> --yes\` deletes one`);
      }
      io.out(`created project ${slug}`);
      return;
    }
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
      if (r.body.apiKeys.length === 0) io.out(`no API keys; create one with ${self(io)} api-keys create <name>`);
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
      if (r.body.signingKeys.length === 0) io.out(`no signing keys; create one with ${self(io)} signing-keys create`);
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
      io.out(r.body.settings.webhookUrl ?? `no webhook URL; set one with ${self(io)} webhooks set <url>`);
      return;
    }
    case "set":
      if (!url) throw new CliError("use irt webhooks set <url>, an https URL");
      await setUrl(url);
      io.out(`events go to ${url}; they're sent once the project has a secret, from ${self(io)} webhooks rotate-secret`);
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
  lobby?: { minPlayers: number; maxPlayers: number; to: { type: string }; stay?: boolean };
}

/** One line per room type: a lobby or party's seats and target, or whether it's native and its schema hash, and the settings it sets. */
function typeLines(types: Record<string, BuildType>): string[] {
  return Object.entries(types).map(([name, t]) => {
    const own = [t.size, t.maxPlayers === undefined ? undefined : `max ${t.maxPlayers} players`, t.retention === undefined ? undefined : `retention ${t.retention}`].filter(Boolean);
    const what = t.lobby ? `${t.lobby.stay ? "party" : "lobby"} of ${t.lobby.minPlayers} to ${t.lobby.maxPlayers} players to ${t.lobby.to.type}` : `${t.native ? "native, " : ""}schema ${t.schemaHash}`;
    return `  room type ${name}: ${what}${own.length ? `, ${own.join(", ")}` : ""}`;
  });
}

interface BuildSummary {
  id: string;
  types: Record<string, BuildType>;
  settings: { rooms?: { buildUpdate?: string } } | null;
  createdAt: string;
  live: boolean;
  rolledBack?: { at: string; to: string; reason: string; undone?: { at: string; reason: string } | null } | null;
}

interface ProjectSummary {
  slug: string;
  name: string;
  region: string;
  liveBuild: string | null;
  settings: { rooms: { buildUpdate: string } };
}

/** Settings as `name  value` lines, nested names joined with dots and lists as JSON. */
function settingLines(settings: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(settings).flatMap(([k, v]) =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? settingLines(v as Record<string, unknown>, `${prefix}${k}.`) : [`${prefix}${k}  ${JSON.stringify(v)}`],
  );
}

function rollbackLine(from: string, r: NonNullable<BuildSummary["rolledBack"]>): string {
  const undone = r.undone ? `; the rollback was undone at ${r.undone.at}: ${r.undone.reason}` : "";
  return `build ${from} crash-looped and was rolled back to build ${r.to} at ${r.at}: ${r.reason}${undone}`;
}

/**
 * The rollback that made the live build live, when it did, so the commands a developer runs
 * after a deploy say their build isn't the one running. Listing builds is best effort.
 */
async function rolledBackTo(io: Io, p: string): Promise<{ to: string; line: string } | undefined> {
  const r = await request<{ builds?: BuildSummary[] }>(io, "GET", `${p}/builds`).catch(() => undefined);
  const builds = r?.body.builds ?? [];
  const live = builds.find((b) => b.live);
  const from = live && builds.find((b) => b.rolledBack?.to === live.id && !b.rolledBack.undone);
  if (!live || !from?.rolledBack) return undefined;
  return { to: live.id, line: rollbackLine(from.id, from.rolledBack) };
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
    if (rolled?.rolledBack) io.out(rollbackLine(rolled.id, rolled.rolledBack));
    const crashed = await liveCrashes(io, p);
    if (crashed?.lastCrash) {
      io.out(`the live build crashed ${crashed.crashes} ${crashed.crashes === 1 ? "time" : "times"} in the last hour, so its rooms may be failing; ${crashLine(crashed.lastCrash)}; see ${self(io)} logs`);
    }
  } else {
    io.out(`no live build; deploy one with ${self(io)} deploy`);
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
    days: { date: string; roomHours: Record<string, number>; connections: number; bytesIn: number; bytesOut: number; voiceMinutes: number; buildMinutes?: number; cost: number }[];
  }>(io, "GET", `${p}/usage${query.size ? `?${query}` : ""}`);
  for (const d of r.body.days) {
    const hours = Object.entries(d.roomHours).map(([size, h]) => `${size} ${h.toFixed(2)}h`);
    const traffic = `${d.connections} connections, ${mb(d.bytesIn + d.bytesOut)} MB`;
    const voice = d.voiceMinutes ? `, ${d.voiceMinutes} voice-minutes` : "";
    const build = d.buildMinutes ? `, ${d.buildMinutes.toFixed(1)} build-minutes` : "";
    io.out(`${d.date}  ${[...hours, traffic].join(", ")}${voice}${build}  $${d.cost.toFixed(2)}`);
  }
  if (r.body.days.length === 0) io.out("no usage");
  io.out(`total $${r.body.cost.toFixed(2)} from ${r.body.from} to ${r.body.to}`);
}

interface BuildStats {
  peakPlayers: number;
  peakRooms: number;
  reconnects: number;
  /** Rooms stopped by their code and room hosts that exited; a control server from before them leaves them out. */
  crashes?: number;
  lastCrash?: { at: string; cause: string; message: string } | null;
  reportedByRooms: {
    errors: number;
    ticks: number;
    tickMsAvg: number | null;
    tickMsMax: number | null;
    /** From control servers since rooms' CPU time was reported; older ones leave them out. */
    ticksRun?: number | null;
    cpuShareAvg?: number | null;
    cpuShareMax?: number | null;
  };
}

/** A crash as one line: its time and the first line of its message, which is a stack for most. */
function crashLine(c: { at: string; message: string }): string {
  return `last crash at ${c.at}: ${c.message.split("\n")[0]}`;
}

/** The live build's crashes in the last hour, or undefined from a control server without them. */
async function liveCrashes(io: Io, p: string): Promise<BuildStats | undefined> {
  const from = new Date(Date.now() - 3_600_000).toISOString();
  const r = await request<{ builds?: (BuildStats & { live: boolean })[] }>(io, "GET", `${p}/stats?from=${encodeURIComponent(from)}`, { allow: [404] });
  const live = r.body.builds?.find((b) => b.live);
  return live?.crashes ? live : undefined;
}

async function stats(io: Io, p: string, flags: { build?: string; from?: string; to?: string }): Promise<void> {
  const query = new URLSearchParams();
  if (flags.from !== undefined) query.set("from", flags.from);
  if (flags.to !== undefined) query.set("to", flags.to);
  const q = query.size ? `?${query}` : "";
  const line = (s: BuildStats) => {
    const r = s.reportedByRooms;
    const percent = (n: number) => `${Math.round(n * 100)}%`;
    const ran = r.ticksRun == null ? "" : `, ran ${percent(r.ticksRun)} of its ticks`;
    const cpu = r.cpuShareAvg == null ? "" : `, CPU ${percent(r.cpuShareAvg)} of reserved, peak ${percent(r.cpuShareMax ?? 0)}`;
    const tick = r.tickMsAvg === null ? "no ticks" : `${r.ticks} ticks, tick avg ${r.tickMsAvg.toFixed(2)} ms, max ${(r.tickMsMax ?? 0).toFixed(2)} ms${ran}${cpu}`;
    const crashes = s.crashes === undefined ? "" : `${s.crashes} ${s.crashes === 1 ? "crash" : "crashes"}, `;
    return `peak ${s.peakPlayers} players, ${s.peakRooms} rooms, ${s.reconnects} reconnects, ${crashes}${r.errors} errors, ${tick}`;
  };
  if (flags.build) {
    const r = await request<{ from: string; to: string; minutes: (BuildStats & { minute: string })[] }>(io, "GET", `${p}/builds/${encodeURIComponent(flags.build)}/stats${q}`);
    for (const m of r.body.minutes) io.out(`${m.minute}  ${line(m)}`);
    if (r.body.minutes.length === 0) io.out(`no stats for build ${flags.build} from ${r.body.from} to ${r.body.to}`);
    return;
  }
  const r = await request<{ from: string; to: string; builds: (BuildStats & { build: string; live: boolean })[] }>(io, "GET", `${p}/stats${q}`);
  for (const b of r.body.builds) {
    io.out(`build ${b.build}${b.live ? " (live)" : ""}  ${line(b)}`);
    if (b.lastCrash) io.out(`  ${crashLine(b.lastCrash)}`);
  }
  if (r.body.builds.length === 0) io.out(`no stats from ${r.body.from} to ${r.body.to}`);
  io.out("tick cost is the room hosts' own measurement, per build; irt dev's inspector shows it per room and hook");
}

interface BuildJob {
  id: string;
  kind: "deploy" | "check";
  pullRequest: number | null;
  tests?: { passed: number; failed: number; skipped: number } | null;
  state: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  branch: string;
  sha: string;
  message: string;
  error: string | null;
  build: string | null;
  live: boolean;
  seconds: number | null;
  cost: number | null;
}

const LOG_POLL_MS = 2000;

function jobActive(state: BuildJob["state"]): boolean {
  return state === "queued" || state === "running";
}

async function buildJobs(io: Io, p: string, args: string[]): Promise<void> {
  const [sub, id] = args;
  if (sub === undefined) {
    const r = await request<{ jobs: BuildJob[] }>(io, "GET", `${p}/build-jobs`);
    if (r.body.jobs.length === 0) io.out("no build jobs; link a GitHub repository in the dashboard's Builds tab, and each push to its branch is built");
    for (const j of r.body.jobs) {
      const duration = j.seconds === null ? "-" : j.seconds >= 60 ? `${Math.floor(j.seconds / 60)}m ${j.seconds % 60}s` : `${j.seconds}s`;
      // A job of a few seconds costs a fraction of a cent.
      const cost = j.cost === null ? "-" : `$${Number(j.cost.toFixed(4))}`;
      const branch = j.kind === "check" ? `${j.branch} (PR #${j.pullRequest} check)` : j.branch;
      const tests = j.tests ? (j.tests.failed > 0 ? `tests ✗ ${j.tests.failed} of ${j.tests.passed + j.tests.failed + j.tests.skipped}` : `tests ✓ ${j.tests.passed}`) : "";
      io.out([j.id, j.sha.slice(0, 7), branch, j.state, duration, cost, tests, j.message].filter(Boolean).join("  "));
    }
    return;
  }
  if (sub !== "logs" || !id) throw new CliError("use irt builds, or irt builds logs <id> with an ID from irt builds");
  const job = `${p}/build-jobs/${encodeURIComponent(id)}`;
  let after = 0;
  for (;;) {
    const r = await request<{ lines: { at: string; step: string; line: string }[]; next: number; state: BuildJob["state"]; truncated: boolean }>(
      io,
      "GET",
      `${job}/log?after=${after}`,
    );
    for (const l of r.body.lines) io.out(`${l.at} ${l.step} ${l.line}`);
    after = r.body.next;
    if (jobActive(r.body.state)) {
      await new Promise((done) => setTimeout(done, LOG_POLL_MS));
      continue;
    }
    // An ended job's log can still be longer than one page.
    if (r.body.lines.length > 0) continue;
    if (r.body.truncated) io.out("the log reached its limit, so its later lines were left out");
    break;
  }
  const j = (await request<BuildJob>(io, "GET", job)).body;
  if (j.tests) {
    const { passed, failed, skipped } = j.tests;
    io.out(`tests: ${[`${passed} passed`, failed && `${failed} failed`, skipped && `${skipped} skipped`].filter(Boolean).join(", ")}`);
    if (failed > 0) {
      const r = await request<{ tests: { file: string; name: string; status: string; message: string | null }[] }>(io, "GET", `${job}/tests`);
      for (const t of r.body.tests.filter((t) => t.status === "failed")) {
        io.out(`✗ ${t.file} › ${t.name}${t.message ? `\n    ${t.message.split("\n")[0]}` : ""}`);
      }
    }
  }
  if (j.state === "succeeded" && j.kind === "check") {
    io.out(`build job ${id} succeeded: pull request #${j.pullRequest}'s schema check passed`);
    return;
  }
  if (j.state === "succeeded") {
    io.out(`build job ${id} succeeded${j.build ? `; its build ${j.build} ${j.live ? "is live" : "isn't live, as a newer job's build went live first"}` : ""}`);
    return;
  }
  throw new CliError(`build job ${id} ${j.state === "cancelled" ? "was cancelled" : "failed"}${j.error ? `: ${j.error}` : ""}`);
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
  io.out(await runningRooms(io, p, id, build?.settings?.rooms?.buildUpdate ?? project.settings.rooms.buildUpdate));
  for (const line of schema) io.out(line);
}

/**
 * Says what happens to the project's running rooms on another build than `id`, which just went
 * live, under `update`, its `rooms.buildUpdate`, read from the project when not given. Counts them
 * from the active rooms the routers list, and leaves the count out when they can't be listed.
 */
async function runningRooms(io: Io, p: string, id: string, update?: string): Promise<string> {
  let count: number | undefined;
  try {
    update ??= (await request<ProjectSummary>(io, "GET", p)).body.settings?.rooms?.buildUpdate;
    const listed = await request<{ rooms: { build?: string | null }[] }>(io, "GET", `${p}/rooms`);
    count = listed.body.rooms.filter((r) => r.build && r.build !== id).length;
  } catch {
    // The deploy is done either way; the line then has no count.
  }
  if (count === 0) return `no running room is on another build; rooms wake on build ${id}`;
  const one = count === 1;
  const rooms = count === undefined ? "running rooms on other builds" : one ? "1 running room on another build" : `${count} running rooms on other builds`;
  if (update === "restart") {
    return `${rooms} ${one ? "moves" : "move"} to build ${id} now: each hibernates and wakes on it, a few a second on each host, and its clients reconnect (rooms.buildUpdate is restart)`;
  }
  const [stay, they, them] = one ? ["stays on its build until it next hibernates", "its", "it"] : ["stay on their builds until they next hibernate", "their", "them"];
  return (
    `${rooms} ${stay}, within a minute of ${they} last player leaving, then ${one ? "wakes" : "wake"} on build ${id} (rooms.buildUpdate is hibernate). ` +
    `Until then a page from build ${id}'s site gets 4004 from ${them} if the schema changed, and calls the build adds fail there; \`${self(io)} restart\` moves ${them} now`
  );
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

