import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_ROOM_TYPE } from "@irtio/protocol";
import { CliError, type Io } from "./api.js";
import { bundleRooms, CONFIG, loadConfig, nativeTypes, SDK_VERSION, siteManifest, stageSite } from "./build.js";
import { type IrtConfig, resolvedLobbies, roomTypes } from "./config.js";
import { type LocalLiveKit, startLiveKit } from "./livekit.js";

/** The room host binary of the @irtio/room package the CLI depends on. */
function roomHostBin(): string {
  let at = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const pkg = join(at, "node_modules", "@irtio", "room");
    if (existsSync(pkg)) {
      const bin = join(realpathSync(pkg), "dist", "bin.js");
      if (existsSync(bin)) return bin;
    }
    const up = dirname(at);
    if (up === at) throw new CliError("can't find @irtio/room's irt-room-host; reinstall @irtio/cli");
    at = up;
  }
}

/**
 * Whether a change to `name`, relative to the project, never needs a rebuild: dot directories
 * and files such as .irt and .git, dependencies, the site build's output, logs and editors'
 * scratch files, such as `notes.md.tmp.1432973.e5741a9f` from a write that renames into place.
 * Output written into the project would otherwise rebuild it forever.
 */
function ignored(name: string, siteOut: string | undefined): boolean {
  if (name.split(/[\\/]/).some((part) => part.startsWith(".") || part === "node_modules")) return true;
  if (siteOut && (name === siteOut || name.startsWith(`${siteOut}/`))) return true;
  return /(\.log|~|\.sw[px]|\.tmp|\.tmp\.[\w.]+)$/.test(name);
}

/** Throws a one-line error when something already listens on the port irt dev would use. */
async function portFree(port: number): Promise<void> {
  if (port === 0) return;
  await new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", (e: NodeJS.ErrnoException) =>
      reject(
        e.code === "EADDRINUSE" ? new CliError(`port ${port} is in use, perhaps by an irt dev or irt-room-host still running; stop it or pass --port`) : e,
      ),
    );
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
  });
}

export interface DevServer {
  url: string;
  /** The project URL the pages it serves declare, such as `http://127.0.0.1:7350/my-game/`. */
  project: string;
  /** Rebuilds the room and site and restarts the room host, as a change to the room's files does. */
  reload(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Runs the project locally: irt-room-host in local mode on a build directory staged in
 * .irt/dev/build, serving every room type and the site on one port with room state in
 * .irt/data, and its URL in .irt/dev/url while it runs. Rebuilds and restarts it on changes to
 * the room's files and irt.config.ts, which it reloads, and rebuilds only the site, leaving rooms
 * running, on other changes the site build may read.
 */
export async function dev(io: Io, root: string, config: IrtConfig, port: number, watchFiles = true): Promise<DevServer> {
  const build = join(root, ".irt", "dev", "build");
  const urlFile = join(root, ".irt", "dev", "url");
  const bin = roomHostBin();
  let child: ChildProcess | undefined;
  let url = "";
  let project = "";
  let inputs = new Set<string>();
  let livekit: LocalLiveKit | undefined;
  let livekitFailed = false;

  const stop = async () => {
    const c = child;
    child = undefined;
    if (!c || c.exitCode !== null) return;
    await new Promise<void>((done) => {
      c.once("exit", () => done());
      c.kill();
    });
  };

  const start = async () => {
    rmSync(build, { recursive: true, force: true });
    const native = await nativeTypes(root, config, join(root, ".irt", "dev", "schema"));
    inputs = new Set([...(await bundleRooms(root, config, join(build, "room"), (line) => io.err(line))), ...native.inputs, join(root, CONFIG)]);
    if (!child) await portFree(port);
    const site = stageSite(root, config, join(build, "site"));
    // Without standard types' schema hashes, which the room host doesn't read.
    const lobbies = resolvedLobbies(config);
    const types = Object.fromEntries(
      Object.entries(roomTypes(config)).map(([name, { room, ...t }]) => [
        name,
        t.native ? { ...t, ...native.types[name], stateVersion: 1, ...(lobbies[name] && { lobby: lobbies[name] }) } : { entry: `${name}.mjs`, ...t },
      ]),
    );
    const manifest = { format: 2, sdk: SDK_VERSION, site: siteManifest(config), settings: config.settings, types };
    mkdirSync(build, { recursive: true });
    writeFileSync(join(build, "irt-build.json"), JSON.stringify(manifest, null, 2));
    // Started on the first build with voice on, and kept across rebuilds; a failure isn't
    // retried, so a failed download doesn't repeat on every save.
    if (config.settings?.voice?.enabled && io.env.IRT_LIVEKIT_URL === undefined && !livekit && !livekitFailed) {
      try {
        livekit = await startLiveKit(io);
        io.out(`irt dev: LiveKit for voice at ${livekit.url}`);
      } catch (e) {
        livekitFailed = true;
        io.err(`irt dev: voice is off locally: ${(e as Error).message}`);
      }
    }
    await stop();
    const env: Record<string, string | undefined> = { ...process.env, IRT_PORT: String(port), IRT_DATA: join(root, ".irt", "data"), IRT_INSPECTOR: "1" };
    if (livekit) Object.assign(env, { IRT_LIVEKIT_URL: livekit.url, IRT_LIVEKIT_KEY: "devkey", IRT_LIVEKIT_SECRET: "secret" });
    // The build directory brings its own settings and site.
    for (const k of ["IRT_SETTINGS", "IRT_SITE", "IRT_CROSS_ORIGIN_ISOLATED", "IRT_ROOM_HOST_SOCKET"]) delete env[k];
    const c = spawn(process.execPath, [bin, build], { cwd: root, stdio: ["ignore", "pipe", "pipe"], env });
    child = c;
    eachLine(c.stderr!, (line) => {
      if (line) io.err(shown(line, parse(line)));
    });
    url = await new Promise<string>((resolve, reject) => {
      eachLine(c.stdout!, (line) => {
        const m = parse(line);
        // irt dev says itself when it listens and restarts.
        if (m?.msg === "listening" && typeof m.url === "string") resolve(m.url);
        else if (line && m?.msg !== "draining") io.out(shown(line, m));
      });
      c.once("exit", (code, signal) => reject(new CliError(`irt-room-host exited with ${code ?? signal} before listening; see its errors above`)));
    });
    port = Number(new URL(url).port);
    project = projectUrl(url, config.project);
    if (site) declareProject(join(build, "site"), project);
    // @irtio/playtest resolves a page's path against it.
    writeFileSync(urlFile, url);
  };
  try {
    await start();
  } catch (e) {
    await livekit?.close();
    throw e;
  }
  // If irt dev exits without stopping them, by a throw or with the test runner that called
  // dev(), the room host and LiveKit would otherwise keep running and keep their ports.
  const orphaned = () => {
    child?.kill();
    livekit?.kill();
  };
  process.on("exit", orphaned);

  // Names here use forward slashes, which normalize and the watcher don't give on Windows.
  const siteSrc = () => (config.site ? normalize(config.site.dir).replaceAll("\\", "/").replace(/\/+$/, "") : undefined);
  const siteOut = () => (config.site?.build ? siteSrc() : undefined);
  // A site build command can read any file, so with one every file the watcher sees counts.
  // Without one, only the room's own files and the site's directory can change the build.
  const relevant = (name: string, path: string) =>
    config.site?.build !== undefined || inputs.has(path) || (siteSrc() !== undefined && (name === siteSrc() || name.startsWith(`${siteSrc()}/`)));
  // The room host serves the site's files from disk on each request, so the site can change
  // under it while its rooms keep running.
  const restageSite = () => {
    const next = join(build, "site.next");
    rmSync(next, { recursive: true, force: true });
    stageSite(root, config, next);
    declareProject(next, project);
    rmSync(join(build, "site"), { recursive: true, force: true });
    renameSync(next, join(build, "site"));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let changed: string | undefined;
  let roomChanged = false;
  let configChanged = false;
  let running: Promise<void> = Promise.resolve();
  const rebuild = (room: boolean, because?: string, reloadConfig = false) => {
    running = running.then(async () => {
      try {
        if (reloadConfig) config = (await loadConfig(root)).config;
        if (room) await start();
        else restageSite();
        const what = room ? "rebuilt and restarted" : "rebuilt the site";
        io.out(`irt dev: ${what} at ${new Date().toLocaleTimeString()}${because ? `, after a change to ${because}` : ""}`);
      } catch (e) {
        io.err(`irt dev: ${(e as Error).message}; fix it and save again`);
      }
    });
    return running;
  };
  const reload = (because?: string) => rebuild(true, because);
  const watcher = watchFiles
    ? watch(root, { recursive: true }, (_event, file) => {
        const name = file?.replaceAll("\\", "/");
        if (!name || ignored(name, siteOut())) return;
        // A file that's gone matters only if the room imported it. Writes to a deleted file
        // still open, such as a log, keep reporting its old name.
        const path = join(root, name);
        if (!existsSync(path) && !inputs.has(path)) return;
        if (!relevant(name, path)) return;
        // Only the room's files restart the room host, which stops its rooms.
        if (inputs.has(path)) {
          if (!roomChanged) changed = name;
          roomChanged = true;
          if (name === CONFIG) configChanged = true;
        } else changed ??= name;
        clearTimeout(timer);
        timer = setTimeout(() => {
          const because = changed;
          const [room, reloadConfig] = [roomChanged, configChanged];
          changed = undefined;
          roomChanged = configChanged = false;
          void rebuild(room, because, reloadConfig);
        }, 250);
      })
    : undefined;

  return {
    get url() {
      return url;
    },
    get project() {
      return project;
    },
    reload,
    close: async () => {
      watcher?.close();
      clearTimeout(timer);
      await running;
      await stop();
      rmSync(urlFile, { force: true });
      await livekit?.close();
      process.off("exit", orphaned);
    },
  };
}

/**
 * The project URL under the room host at `url`. Listening on every interface, it names this
 * machine's network address, so a page opened from a phone on the network reaches it too.
 */
function projectUrl(url: string, slug: string): string {
  const at = new URL(url);
  if (at.hostname === "0.0.0.0" || at.hostname === "[::]") {
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((a) => a?.family === "IPv4" && !a.internal);
    at.hostname = lan?.address ?? "localhost";
  }
  return `${at.origin}/${slug}/`;
}

const DECLARED = /<meta\s[^>]*name\s*=\s*["']?irt-project["'\s/>]/i;

/**
 * Adds `<meta name="irt-project">` to each page in `dir` whose head doesn't declare a project URL,
 * at the end of its head, or of the page without one, as the sites Worker does.
 */
function declareProject(dir: string, project: string): void {
  if (!existsSync(dir)) return;
  const tag = `<meta name="irt-project" content="${project}">`;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".html")) continue;
    const path = join(entry.parentPath, entry.name);
    const html = readFileSync(path, "utf8");
    const end = html.search(/<\/head\s*>/i);
    if (DECLARED.test(end < 0 ? html : html.slice(0, end))) continue;
    writeFileSync(path, end < 0 ? html + tag : html.slice(0, end) + tag + html.slice(end));
  }
}

/** A room as `irt logs` and `irt dev` show it: its ID, and its type unless that's the default. */
export function roomLabel(room: string, type: unknown): string {
  return typeof type === "string" && type !== DEFAULT_ROOM_TYPE ? `${room} (${type})` : room;
}

type HostLine = { msg?: unknown; url?: unknown; room?: unknown; type?: unknown; console?: unknown } | undefined;

function parse(line: string): HostLine {
  if (!line.startsWith("{")) return undefined;
  try {
    return JSON.parse(line) as HostLine;
  } catch {
    return undefined;
  }
}

/** A line of the room host's output as irt dev prints it: what room code printed follows its room. */
function shown(line: string, m: HostLine): string {
  return typeof m?.room === "string" && typeof m.console === "string" ? `[${roomLabel(m.room, m.type)}] ${m.console}` : line;
}

/** Calls `each` with every line `stream` writes, keeping a partial line until it ends or the stream does. */
function eachLine(stream: NodeJS.ReadableStream, each: (line: string) => void): void {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (d: string) => {
    buf += d;
    const lines = buf.split("\n");
    buf = lines.pop()!;
    for (const line of lines) each(line);
  });
  stream.on("end", () => {
    if (buf) each(buf);
  });
}
