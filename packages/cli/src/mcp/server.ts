import { DEFAULT_ROOM_TYPE, readProblem } from "@irtio/protocol";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/**
 * The most characters one tool result holds, about 8,000 tokens. Clients cut or refuse larger
 * results (Claude Code warns above 10,000 tokens).
 */
export const RESULT_BUDGET = 32_000;

/** Calls the control server API, throwing an Error whose one-line message says what to do. */
export type Request = <T = any>(method: string, path: string, opts?: { body?: unknown; allow?: number[] }) => Promise<{ status: number; body: T }>;

export interface Options {
  request: Request;
  /** The project a tool acts on when the agent names none; rejects when there's no default. */
  project: () => Promise<string>;
  /** Registers the tools that change rooms, builds and bans. */
  allowWrites: boolean;
}

const VERSION = "5.6.0";

const INSTRUCTIONS = `IRT hosts multiplayer rooms for web games: room code written with @irtio/room runs on IRT's machines, clients connect with @irtio/client, and rooms hibernate when empty and wake on connect.

Before writing or changing IRT code, read the docs rather than guessing at the API: https://irt.io/llms-small.txt is the whole integration on one page, and https://irt.io/llms.txt indexes every page, each readable as Markdown.

The project tools read the IRT project named in irt.config.ts in the directory this server started in, or the one passed as project. They use the irt CLI's login (irt login) or IRT_TOKEN.`;

const WRITES_OFF = `Write tools are off, so you can't create or delete rooms, send rooms messages or requests, make builds live, start build jobs or ban players. If the user wants you to, they can restart this server as irt mcp --allow-writes; otherwise suggest the irt CLI command for them to run.`;

const WRITES_ON = `Write tools are on: create_room, delete_room, send_room_message, fetch_room, make_build_live, start_build_job, ban_player and unban_player change the live project. Confirm with the user before deleting rooms, making a build live, starting a build job, which costs build-minutes and makes its build live, or banning a player.`;

const project = z
  .string()
  .optional()
  .describe("The project slug, such as space-race. Defaults to irt.config.ts's project in the server's directory, or irt mcp --project.");
const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };

const roomId = z.string().min(1).describe("The room ID, from list_rooms.");

// A tool's text, or its error as a result the agent sees. The CLI's request and the tools throw
// errors whose message says what to do.
function guard<A>(run: (args: A) => Promise<string> | string): (args: A) => Promise<CallToolResult> {
  return async (args) => {
    try {
      return { content: [{ type: "text", text: await run(args) }] };
    } catch (e) {
      return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
    }
  };
}

type Build = { id: string; types: Record<string, Record<string, unknown>> } & Record<string, unknown>;

/** A build without its room types' schemas, which can be large; each type's schema hash stands for its schema. */
function withoutSchemas(b: Build): Build {
  return { ...b, types: Object.fromEntries(Object.entries(b.types).map(([name, { schema: _, ...t }]) => [name, t])) };
}

function json(v: unknown): string {
  return JSON.stringify(v, null, 2);
}

// Keeps a result within the budget; `advice` says how to get the rest.
function fit(s: string, advice: string): string {
  if (s.length <= RESULT_BUDGET) return s;
  const room = RESULT_BUDGET - advice.length - 100;
  return `${s.slice(0, room)}\n\n[cut at ${room} of ${s.length} characters; ${advice}]`;
}

function duration(s: string): number {
  const m = /^([1-9][0-9]*)([mhd])$/.exec(s);
  if (!m) throw new Error(`${s} isn't a duration; use minutes, hours or days, such as 30m, 12h or 7d`);
  return Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"];
}

function logLine(l: unknown): string {
  if (l && typeof l === "object") {
    const { at, room, roomType, stream, level, line } = l as Record<string, unknown>;
    // As `irt logs` prints them: a room's type only when it isn't default, - for no room, and
    // the level, or the stream for a line from before levels.
    const label = typeof room !== "string" ? "-" : typeof roomType === "string" && roomType !== DEFAULT_ROOM_TYPE ? `${room} (${roomType})` : room;
    const tag = typeof level === "string" ? level : stream;
    if (typeof line === "string") return [at, label, tag, line].filter((x) => x !== undefined && x !== "").join(" ");
  }
  return JSON.stringify(l);
}

/** The IRT MCP server: read-only project tools, and write tools when allowed. */
export function createServer(opts: Options): McpServer {
  const server = new McpServer({ name: "irt", version: VERSION }, { instructions: `${INSTRUCTIONS}\n\n${opts.allowWrites ? WRITES_ON : WRITES_OFF}` });

  const slug = async (given: string | undefined) => {
    if (given) return given;
    try {
      return await opts.project();
    } catch (e) {
      throw new Error(`no project given and no default project (${(e as Error).message}); pass project, with a slug from list_projects`);
    }
  };

  // Answers a 404 with the server's message and `hint`, which says how to find the right name.
  const call = async <T = any>(method: string, path: string, hint: string, body?: unknown): Promise<T> => {
    const r = await opts.request<T>(method, path, { body, allow: [404] });
    if (r.status === 404) throw new Error(`${readProblem(r.body).detail ?? `${path} wasn't found`}; ${hint}`);
    return r.body;
  };
  const projectPath = async (given: string | undefined) => {
    const s = await slug(given);
    return { slug: s, p: `/projects/${encodeURIComponent(s)}`, hint: `check the slug ${s} with list_projects` };
  };
  const roomHint = (s: string, id: string) => `check the room ID ${id} with list_rooms {"project": "${s}", "status": "all"}; deleted rooms are gone for good`;

  server.registerTool(
    "whoami",
    {
      description:
        "Show who the IRT login acts as: the user, tenant, credit balance in USD and whether the tenant is suspended. Fails with an API key, which is scoped to one project; use project_status then.",
      annotations: READ,
    },
    guard(async () => json(await call("GET", "/me", "the login has no user; an API key can't read /me"))),
  );

  server.registerTool(
    "list_projects",
    {
      description:
        "List the IRT projects of the logged-in user's tenant, with their slugs. Needs a personal token (irt login); an API key sees only its own project.",
      annotations: READ,
    },
    guard(async () => {
      const r = await call<{ projects: { slug: string; name: string; region?: string; liveBuild?: string | null }[] }>("GET", "/projects", "");
      if (r.projects.length === 0) return "no projects; the user creates one with irt projects create <slug>";
      return fit(json(r.projects), "the user lists them all with irt projects list");
    }),
  );

  server.registerTool(
    "project_status",
    {
      description:
        "Show a project: its region, settings (and which build declared each), client config, the live build, and how many rooms and players are active now.",
      inputSchema: { project },
      annotations: READ,
    },
    guard(async (args) => {
      const { p, hint } = await projectPath(args.project);
      const info = await call<{ liveBuild: string | null } & Record<string, unknown>>("GET", p, hint);
      const builds = info.liveBuild ? (await call<{ builds: Build[] }>("GET", `${p}/builds`, hint)).builds : [];
      const live = builds.find((b) => b.id === info.liveBuild);
      let rooms = 0;
      let players = 0;
      for (let cursor: string | null = null; ;) {
        const page: { rooms: { players: number }[]; cursor?: string | null } = await call(
          "GET",
          `${p}/rooms${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
          hint,
        );
        rooms += page.rooms.length;
        players += page.rooms.reduce((n, x) => n + x.players, 0);
        cursor = page.cursor ?? null;
        if (!cursor) break;
      }
      const liveBuild = live ? withoutSchemas(live) : info.liveBuild ? { id: info.liveBuild } : null;
      return fit(
        json({ project: info, liveBuild, active: { rooms, players } }) + (info.liveBuild ? "" : "\n\nNo build is live; the user deploys one with irt deploy."),
        "list_builds shows the builds",
      );
    }),
  );

  server.registerTool(
    "list_builds",
    {
      description:
        "List a project's builds, newest first, with which one is live, its SDK version, whether it has a site, the settings it declares, and its room types (types): each type's schema hash (the schema itself is left out), room state version (stateVersion), entry, or native: true and lobby for a lobby or party type (a party's lobby has stay: true), which has no room code, and its own size, maxPlayers and retention.",
      inputSchema: { project, limit: z.number().int().min(1).max(100).optional().describe("How many builds; default 10.") },
      annotations: READ,
    },
    guard(async (args) => {
      const { p, hint } = await projectPath(args.project);
      const r = await call<{ builds: Build[] }>("GET", `${p}/builds`, hint);
      if (r.builds.length === 0) return "no builds; the user uploads one with irt deploy";
      const shown = r.builds.slice(0, args.limit ?? 10).map(withoutSchemas);
      const more = r.builds.length - shown.length;
      return fit(json(shown) + (more > 0 ? `\n\n${more} older builds not shown; raise limit to see them.` : ""), "lower limit");
    }),
  );

  server.registerTool(
    "list_rooms",
    {
      description:
        'List a project\'s rooms, one JSON object per line. status "active" (the default) is the rooms running now, as the router reports them; "all" adds hibernated rooms, 500 a page. Pass the returned cursor to get the next page.',
      inputSchema: {
        project,
        status: z.enum(["active", "all"]).optional().describe('"active" or "all"; default "active".'),
        public: z.boolean().optional().describe('Only public rooms; only with status "active".'),
        cursor: z.string().optional().describe("The cursor from the previous page."),
      },
      annotations: READ,
    },
    guard(async (args) => {
      if (args.public && args.status === "all") throw new Error('public works only with status "active"; leave out one of them');
      const { p, hint } = await projectPath(args.project);
      const query = new URLSearchParams();
      if (args.status === "all") query.set("status", "all");
      if (args.public) query.set("public", "1");
      if (args.cursor) query.set("cursor", args.cursor);
      const r = await call<{ rooms: unknown[]; cursor?: string | null }>("GET", `${p}/rooms${query.size ? `?${query}` : ""}`, hint);
      if (r.rooms.length === 0) return args.status === "all" ? "no rooms" : 'no active rooms; status "all" includes hibernated ones';
      const lines = r.rooms.map((x) => JSON.stringify(x));
      const next = r.cursor ? `\n\nMore rooms: call again with cursor ${JSON.stringify(r.cursor)}.` : "";
      const body = lines.join("\n");
      if (body.length + next.length <= RESULT_BUDGET) return body + next;
      let kept = 0;
      let size = 0;
      while (kept < lines.length && size + lines[kept]!.length + 1 < RESULT_BUDGET - 600) size += lines[kept++]!.length + 1;
      return `${lines.slice(0, kept).join("\n")}\n\n[${lines.length - kept} more rooms on this page aren't shown, to keep the result small; read one with get_room, or have the user run irt rooms list --all]${next}`;
    }),
  );

  server.registerTool(
    "get_room",
    {
      description:
        "Show one room: its status (active, waking or hibernated), build, size, whether it's public, its join code, meta and player count. Doesn't wake a hibernated room.",
      inputSchema: { project, id: roomId },
      annotations: READ,
    },
    guard(async (args) => {
      const { slug: s, p } = await projectPath(args.project);
      return fit(
        json(await call("GET", `${p}/rooms/${encodeURIComponent(args.id)}`, roomHint(s, args.id))),
        "the room's meta is large; get_room_state reads its state",
      );
    }),
  );

  server.registerTool(
    "get_room_state",
    {
      description:
        "Read a room's room.state, the state its room code keeps. Wakes a hibernated room to read it, which starts billing room-hours until it hibernates again; check get_room's status first if that matters.",
      inputSchema: { project, id: roomId },
      annotations: READ,
    },
    guard(async (args) => {
      const { slug: s, p } = await projectPath(args.project);
      const state = await call("GET", `${p}/rooms/${encodeURIComponent(args.id)}/state`, roomHint(s, args.id));
      return fit(
        json(state),
        "the state is too large to read whole here; use fetch_room with a path the room's fetch answers with the part you need",
      );
    }),
  );

  server.registerTool(
    "tail_logs",
    {
      description:
        "Read a project's recent room host output (console.log and errors from room code), oldest first, as `time room level line`. Use it after a deploy or when a room misbehaves; level warn finds problems without the chatter.",
      inputSchema: {
        project,
        since: z.string().optional().describe("How far back: a duration such as 15m, 2h or 1d, or an ISO 8601 time. Default: what the hosts keep."),
        room: z.string().optional().describe("Only this room's lines."),
        level: z.enum(["debug", "info", "warn", "error"]).optional().describe("Only lines at this level or above. Default: every line."),
        lines: z.number().int().min(1).max(1000).optional().describe("The most recent lines to return; default 100."),
      },
      annotations: READ,
    },
    guard(async (args) => {
      const { p, hint } = await projectPath(args.project);
      const query = new URLSearchParams();
      if (args.since) {
        const at = /^\d+[mhd]$/.test(args.since) ? new Date(Date.now() - duration(args.since)) : new Date(args.since);
        if (Number.isNaN(at.getTime()))
          throw new Error(`since ${args.since} isn't a duration or a time; use 15m, 2h, 1d or an ISO 8601 time such as 2026-11-04T10:00:00Z`);
        query.set("since", at.toISOString());
      }
      if (args.room) query.set("room", args.room);
      if (args.level) query.set("level", args.level);
      const r = await call<{ lines?: unknown[] }>("GET", `${p}/logs${query.size ? `?${query}` : ""}`, hint);
      const all = r.lines ?? [];
      const tail = all.slice(-(args.lines ?? 100)).map(logLine);
      if (tail.length === 0) return `no log lines${args.room ? ` from room ${args.room}` : ""}${args.since ? ` since ${args.since}` : ""}`;
      let size = 0;
      let from = tail.length;
      while (from > 0 && size + tail[from - 1]!.length + 1 < RESULT_BUDGET - 300) size += tail[--from]!.length + 1;
      const dropped = all.length - (tail.length - from);
      return (dropped > 0 ? `[${dropped} earlier lines not shown; narrow with since or room]\n` : "") + tail.slice(from).join("\n");
    }),
  );

  server.registerTool(
    "usage",
    {
      description:
        "Show a project's usage and cost by day: room-hours by room size, connections, traffic, voice-minutes and cost in USD. Dates are UTC and inclusive; the default is the last 30 days.",
      inputSchema: {
        project,
        from: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD, in UTC")
          .optional()
          .describe("First day, YYYY-MM-DD."),
        to: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD, in UTC")
          .optional()
          .describe("Last day, YYYY-MM-DD."),
      },
      annotations: READ,
    },
    guard(async (args) => {
      const { p, hint } = await projectPath(args.project);
      const query = new URLSearchParams();
      if (args.from) query.set("from", args.from);
      if (args.to) query.set("to", args.to);
      return fit(json(await call("GET", `${p}/usage${query.size ? `?${query}` : ""}`, hint)), "ask for fewer days with from and to");
    }),
  );

  server.registerTool(
    "list_bans",
    {
      description: "List the bans in force on a project, newest first: the player ID, reason and expiry (null for permanent).",
      inputSchema: { project },
      annotations: READ,
    },
    guard(async (args) => {
      const { p, hint } = await projectPath(args.project);
      const r = await call<{ bans: unknown[] }>("GET", `${p}/bans`, hint);
      return r.bans.length === 0 ? "no bans" : fit(json(r.bans), "the newest bans are first");
    }),
  );

  server.registerTool(
    "list_build_jobs",
    {
      description:
        "List a project's last 50 build jobs, newest first: each push to its linked GitHub branch, and each pull request's schema check (kind check). A job is queued, running, succeeded, failed or cancelled, with its error, the build it made and whether that went live, and its seconds and cost in USD once it ends. Empty when no repository is linked.",
      inputSchema: { project },
      annotations: READ,
    },
    guard(async (args) => {
      const { p, hint } = await projectPath(args.project);
      const r = await call<{ jobs: unknown[] }>("GET", `${p}/build-jobs`, hint);
      if (r.jobs.length === 0) return "no build jobs; a GitHub repository is linked in the dashboard's Builds tab, and each push to its branch is built";
      return fit(json(r.jobs), "the newest jobs are first; read one's log with get_build_job_log");
    }),
  );

  server.registerTool(
    "get_build_job_log",
    {
      description:
        "Read a build job's log, oldest line first, each with its time and step (checkout, install, build, cache): up to 1,000 lines after line `after`. When the job failed, its error from list_build_jobs says why in short; the log's last lines say why in full. Pass the result's next as `after` for more.",
      inputSchema: {
        project,
        id: z.string().min(1).describe("The build job's ID, from list_build_jobs."),
        after: z.number().int().min(0).optional().describe("The number of the line to read after; 0, the default, reads from the start."),
      },
      annotations: READ,
    },
    guard(async (args) => {
      const { slug: s, p } = await projectPath(args.project);
      const r = await call<{ lines: { at: string; step: string; line: string }[]; next: number; state: string; truncated: boolean }>(
        "GET",
        `${p}/build-jobs/${encodeURIComponent(args.id)}/log?after=${args.after ?? 0}`,
        `check the job ID ${args.id} with list_build_jobs {"project": "${s}"}`,
      );
      const lines = r.lines.map((l) => `${l.at} ${l.step} ${l.line}`).join("\n");
      const end = r.state === "queued" || r.state === "running" ? `the job is ${r.state}, so more lines may come` : `the job ${r.state}`;
      const footer = `[next: ${r.next}; ${end}${r.truncated ? "; the log reached its 5 MB limit, so later lines were left out" : ""}]`;
      return fit(`${lines || "no lines"}\n\n${footer}`, `read on with after set to a later line number`);
    }),
  );

  server.registerTool(
    "get_build_job_tests",
    {
      description:
        "Read the tests a build job ran, for a project whose link runs tests on build: each test's file, name, and passed, failed or skipped, failures first with their messages. A job's tests field in list_build_jobs counts them.",
      inputSchema: { project, id: z.string().min(1).describe("The build job's ID, from list_build_jobs.") },
      annotations: READ,
    },
    guard(async (args) => {
      const { slug: s, p } = await projectPath(args.project);
      const r = await call<{ tests: { file: string; name: string; status: string; message: string | null }[] }>(
        "GET",
        `${p}/build-jobs/${encodeURIComponent(args.id)}/tests`,
        `check the job ID ${args.id} with list_build_jobs {"project": "${s}"}`,
      );
      if (r.tests.length === 0) return "no test results; the job ran no tests, or its test runner wrote no JUnit report";
      const lines = r.tests.map((t) => `${t.status === "failed" ? "✗" : t.status === "skipped" ? "-" : "✓"} ${t.file} › ${t.name}${t.message ? `\n    ${t.message.split("\n").join("\n    ")}` : ""}`);
      return fit(lines.join("\n"), "failed tests are first");
    }),
  );

  if (!opts.allowWrites) return server;

  server.registerTool(
    "create_room",
    {
      description: "Create a room in a project. Returns the room, with its join code if one was asked for. Rooms count toward the project's limits.maxRooms.",
      inputSchema: {
        project,
        id: z.string().min(1).optional().describe("The room ID; default: one the server picks."),
        type: z.string().min(1).optional().describe("The room type, one of the live build's types from list_builds; default the type named default."),
        public: z.boolean().optional().describe("List the room for clients' public room list; default false."),
        joinCode: z.boolean().optional().describe("Give the room a join code; default false."),
        size: z.enum(["standard", "large", "extra-large"]).optional().describe("The room size; default the room type's size, else the project's rooms.size."),
        retention: z.string().optional().describe("How long the room is kept after it hibernates, such as none, 12h, 30d or forever; without it the room follows its type's retention in the live build, else the project's."),
        meta: z.record(z.string(), z.unknown()).optional().describe("The room's meta, a JSON object clients can read."),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    guard(async ({ project: given, ...body }) => {
      const { p, hint } = await projectPath(given);
      return json(await call("POST", `${p}/rooms`, hint, body));
    }),
  );

  server.registerTool(
    "delete_room",
    {
      description: "Delete a room for good: its connections close and its room state is removed. It can't be undone; confirm with the user first.",
      inputSchema: { project, id: roomId },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    guard(async (args) => {
      const { slug: s, p } = await projectPath(args.project);
      await call("DELETE", `${p}/rooms/${encodeURIComponent(args.id)}`, roomHint(s, args.id));
      return `deleted room ${args.id} of ${s}`;
    }),
  );

  server.registerTool(
    "send_room_message",
    {
      description:
        "Send a server message to a lobby or party room, as a backend does: the room sends it to every connection. Room code takes requests with fetch_room instead. Wakes a hibernated room.",
      inputSchema: { project, id: roomId, message: z.unknown().describe('Any JSON value the room code handles, such as {"type": "reset"}.') },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    guard(async (args) => {
      const { slug: s, p } = await projectPath(args.project);
      const r = await call("POST", `${p}/rooms/${encodeURIComponent(args.id)}/messages`, roomHint(s, args.id), { message: args.message ?? null });
      return fit(json(r ?? null), "the reply is too large; have the room answer with less");
    }),
  );

  server.registerTool(
    "fetch_room",
    {
      description:
        "Send an HTTP request to a room's fetch handler, as a backend does, and return its JSON response. The path is below the room's /fetch, such as /scores?top=10; a body is sent as JSON. Wakes a hibernated room.",
      inputSchema: {
        project,
        id: roomId,
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional().describe("Default GET, or POST with a body."),
        path: z.string().startsWith("/").describe("The path below /fetch, with any query, such as /scores?top=10."),
        body: z.unknown().optional().describe("A JSON body."),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    guard(async (args) => {
      const { slug: s, p } = await projectPath(args.project);
      const method = args.method ?? (args.body === undefined ? "GET" : "POST");
      const r = await call(method, `${p}/rooms/${encodeURIComponent(args.id)}/fetch${args.path}`, roomHint(s, args.id), args.body);
      return fit(json(r ?? null), "the response is too large; have the room answer with less");
    }),
  );

  server.registerTool(
    "start_build_job",
    {
      description:
        "Build the project's linked GitHub branch's newest commit, or one commit of it by SHA, in a build job; its build goes live when it succeeds. Charged by the build-minute from the account's credit. Follow it with list_build_jobs and get_build_job_log, and confirm with the user first.",
      inputSchema: {
        project,
        sha: z.string().regex(/^[0-9a-f]{7,40}$/).optional().describe("The commit's SHA; the branch's newest commit when left out."),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    guard(async (args) => {
      const { slug: s, p, hint } = await projectPath(args.project);
      const job = await call<{ id: string; sha: string; state: string; error: string | null }>("POST", `${p}/build-jobs`, hint, args.sha ? { sha: args.sha } : {});
      if (job.state === "failed") return `build job ${job.id} of ${s} failed at once: ${job.error}`;
      return `build job ${job.id} of ${s} is ${job.state}, building ${job.sha.slice(0, 7)}; follow it with get_build_job_log {"project": "${s}", "id": "${job.id}"}`;
    }),
  );

  server.registerTool(
    "make_build_live",
    {
      description:
        "Make a build live: the site switches at once, its declared settings become the project's, and running rooms move to it per rooms.buildUpdate. Making an older build live is a rollback: rooms whose room state is at a newer stateVersion lose progress since the migration, or fail to wake. Check list_builds and confirm with the user first.",
      inputSchema: { project, build: z.string().min(1).describe("The build ID, from list_builds.") },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    guard(async (args) => {
      const { slug: s, p } = await projectPath(args.project);
      await call("POST", `${p}/builds/${encodeURIComponent(args.build)}/live`, `check the build ID ${args.build} with list_builds {"project": "${s}"}`);
      return `build ${args.build} is live on ${s}`;
    }),
  );

  server.registerTool(
    "ban_player",
    {
      description:
        "Ban a player from every room of the project, or change an existing ban's reason and length. Their connections close within seconds. Confirm with the user first.",
      inputSchema: {
        project,
        player: z.string().min(1).describe("The player ID: a player token's sub, or a guest: ID."),
        reason: z.string().optional().describe("Why, at most 1000 bytes; shown in list_bans."),
        duration: z.string().optional().describe("How long, such as 30m, 12h or 7d; default permanent."),
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    guard(async (args) => {
      const { p, hint } = await projectPath(args.project);
      const body: Record<string, unknown> = { player: args.player };
      if (args.reason !== undefined) body.reason = args.reason;
      if (args.duration !== undefined) body.expiresAt = new Date(Date.now() + duration(args.duration)).toISOString();
      return json(await call("POST", `${p}/bans`, hint, body));
    }),
  );

  server.registerTool(
    "unban_player",
    {
      description: "Lift a player's ban on the project.",
      inputSchema: { project, player: z.string().min(1).describe("The player ID, from list_bans.") },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard(async (args) => {
      const { slug: s, p } = await projectPath(args.project);
      await call("DELETE", `${p}/bans/${encodeURIComponent(args.player)}`, `list_bans {"project": "${s}"} shows the players with a ban in force`);
      return `unbanned ${args.player} on ${s}`;
    }),
  );

  return server;
}

/** Serves `createServer(opts)` over stdin and stdout until stdin closes. Nothing else may write to stdout. */
export async function serve(opts: Options): Promise<void> {
  const server = createServer(opts);
  const closed = new Promise<void>((done) => {
    process.stdin.once("end", done);
    process.stdin.once("close", done);
  });
  await server.connect(new StdioServerTransport());
  await closed;
  await server.close();
}
