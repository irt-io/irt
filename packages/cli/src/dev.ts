import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, type FSWatcher, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, watch, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join, matchesGlob, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_ROOM_TYPE } from "@irtio/protocol";
import { CliError, type Io } from "./api.js";
import { bundleRooms, CONFIG, loadConfig, lobbyManifest, runningDev, SDK_VERSION, siteManifest, stageSite, voiceTypes, voiceWarning } from "./build.js";
import { type IrtConfig, roomTypes } from "./config.js";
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
 * scratch files, such as `notes.md.tmp.1432973.e5741a9f` from a write that renames into place,
 * `sed -i`'s `sedXk3fQ2`, vim's `4913` and Emacs's `#notes.md#`, and the
 * `vite.config.ts.timestamp-1733664000000-3f2a.mjs` Vite writes beside its config on each build.
 * Output written into the project would otherwise rebuild it forever.
 */
function ignored(name: string, siteOut: string | undefined): boolean {
  if (name.split(/[\\/]/).some((part) => part.startsWith(".") || part === "node_modules")) return true;
  if (siteOut && (name === siteOut || name.startsWith(`${siteOut}/`))) return true;
  if (/(^|\/)(sed[A-Za-z0-9]{6}|4913|#[^/]*#)$/.test(name)) return true;
  return /(\.log|~|\.sw[px]|\.tmp|\.tmp\.[\w.]+|\.timestamp-[\w-]+\.[cm]?js)$/.test(name);
}

/** Directories that tests and tools write their output to, which no site build reads. */
const OUTPUT_DIRS = ["dist", "coverage", "test-results", "playwright-report", "blob-report", "screenshots"];

/**
 * The globs a `site.watch` entry stands for: without a leading `./`, and a directory, an entry
 * with no glob characters, also covers what's under it.
 */
function watchGlobs(entry: string): string[] {
  const glob = entry.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  return /[*?[\]{}]/.test(glob) ? [glob] : [glob, `${glob}/**`];
}

/** Why the file watcher failed, naming the system limit when it's one that other programs use up. */
function watchError(e: NodeJS.ErrnoException): string {
  if (process.platform === "linux" && e.code === "EMFILE") return "can't watch files: this user's inotify instances are used up (fs.inotify.max_user_instances)";
  if (process.platform === "linux" && e.code === "ENOSPC") return "can't watch files: this user's inotify watches are used up (fs.inotify.max_user_watches)";
  return `can't watch files: ${e.message}`;
}

/**
 * Calls `changed` every second with the name, relative to `root`, of each file whose size or
 * modification time changed, or that came or went, leaving out what `skip` names.
 */
function pollFiles(root: string, skip: (name: string) => boolean, changed: (name: string) => void): { close(): void } {
  const scan = () => {
    const files = new Map<string, string>();
    const walk = (dir: string, prefix: string) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const name = `${prefix}${e.name}`;
        if (skip(name)) continue;
        if (e.isDirectory()) walk(join(dir, e.name), `${name}/`);
        else {
          try {
            const s = statSync(join(dir, e.name));
            files.set(name, `${s.size}:${s.mtimeMs}`);
          } catch {
            // Gone since it was listed; the next scan doesn't see it either.
          }
        }
      }
    };
    walk(root, "");
    return files;
  };
  let seen = scan();
  const timer = setInterval(() => {
    const now = scan();
    for (const [name, stamp] of now) if (seen.get(name) !== stamp) changed(name);
    for (const name of seen.keys()) if (!now.has(name)) changed(name);
    seen = now;
  }, 1000);
  return { close: () => clearInterval(timer) };
}

/**
 * Watches `root` and each directory under it that `skip` doesn't name, with a watch of its own,
 * calling `changed` with the name, relative to `root`, of what changed in one. It's how Node's
 * recursive watch works on Linux, but that one watches dependencies and dot directories too, and
 * throws from its own handler when a new directory's watch can't be added, as when other
 * programs have used up the system's; here that calls `failed`, once, after closing every watch.
 */
function watchTree(root: string, skip: (name: string) => boolean, changed: (name: string) => void, failed: (e: NodeJS.ErrnoException) => void): { close(): void } {
  const watchers = new Map<string, FSWatcher>();
  let closed = false;
  const close = () => {
    closed = true;
    for (const w of watchers.values()) w.close();
    watchers.clear();
  };
  const fail = (e: NodeJS.ErrnoException) => {
    if (closed) return;
    close();
    failed(e);
  };
  const gone = (e: NodeJS.ErrnoException) => e.code === "ENOENT" || e.code === "ENOTDIR";
  const add = (name: string) => {
    if (closed || watchers.has(name)) return;
    let w: FSWatcher;
    try {
      w = watch(join(root, name), (_event, file) => {
        if (!file || closed) return;
        const entry = name ? `${name}/${file}` : file;
        changed(entry);
        // A directory removed and made again at once, as by `rm -rf gen; mkdir -p gen/sub`, is a
        // new one whose old watches see nothing, so its watches are added again.
        for (const [watched, old] of watchers) {
          if (watched === entry || watched.startsWith(`${entry}/`)) {
            old.close();
            watchers.delete(watched);
          }
        }
        if (skip(entry)) return;
        try {
          // Symbolic links to directories aren't followed, as scan doesn't at the start.
          if (lstatSync(join(root, entry)).isDirectory()) scan(entry);
        } catch {
          // Gone already.
        }
      });
    } catch (e) {
      if (!gone(e as NodeJS.ErrnoException)) fail(e as NodeJS.ErrnoException);
      return;
    }
    w.on("error", (e: NodeJS.ErrnoException) => {
      w.close();
      if (watchers.get(name) !== w) return;
      watchers.delete(name);
      if (existsSync(join(root, name))) fail(e);
    });
    watchers.set(name, w);
  };
  const scan = (name: string) => {
    add(name);
    let entries;
    try {
      entries = readdirSync(join(root, name), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const entry = name ? `${name}/${e.name}` : e.name;
      if (e.isDirectory() && !skip(entry)) scan(entry);
    }
  };
  scan("");
  return { close };
}

/** Whether git ignores `name`, relative to `root`; false outside a repository or without git. */
function gitIgnored(root: string, name: string): boolean {
  try {
    execFileSync("git", ["check-ignore", "-q", "--", name], { cwd: root, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// A room host that exits sooner after starting is likely to again, so it isn't restarted.
const RESTART_AFTER = 10_000;

// How often a running irt dev touches .irt/dev/pid, and how long after the last touch another
// may take the file over.
const HEARTBEAT = 20_000;
const STARTING = 60_000;

/**
 * Writes this process's ID to .irt/dev/pid, refusing while another irt dev runs in the project:
 * two would delete each other's build directory and race their room hosts for the port. The
 * file names one when its process answers at .irt/dev/url for this project, or touched the file
 * lately, as one does every `HEARTBEAT` while it runs, building or not, with its room host up
 * or not; a process the file names otherwise, as after irt dev was killed outright and its ID
 * reused, isn't one.
 */
async function claimDev(root: string, pidFile: string): Promise<void> {
  mkdirSync(dirname(pidFile), { recursive: true });
  for (;;) {
    try {
      writeFileSync(pidFile, String(process.pid), { flag: "wx" });
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const pid = runningDev(pidFile);
    if (pid !== undefined) {
      let written = 0;
      try {
        written = statSync(pidFile).mtimeMs;
      } catch {
        continue;
      }
      if (Date.now() - written < STARTING || (await findDev(root))?.running) {
        const stopIt = process.platform === "win32" ? `Stop-Process -Id ${pid}` : `kill ${pid}`;
        throw new CliError(`this project's irt dev is already running as process ${pid}; stop it with \`${stopIt}\` first`);
      }
    }
    rmSync(pidFile, { force: true });
  }
}

/**
 * Throws a one-line error when something already listens on the port irt dev would use, naming
 * this project's irt dev when one is still running, as it is after a tool or terminal that
 * started it went away without stopping it.
 */
async function portFree(port: number, pidFile: string): Promise<void> {
  if (port === 0) return;
  const inUse = () => {
    const pid = runningDev(pidFile);
    if (pid === undefined) return `port ${port} is in use, perhaps by an irt dev or irt-room-host still running; stop it or pass --port`;
    const stopIt = process.platform === "win32" ? `Stop-Process -Id ${pid}` : `kill ${pid}`;
    return `port ${port} is in use by this project's irt dev, still running as process ${pid}; stop it with \`${stopIt}\` or pass --port`;
  };
  await new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", (e: NodeJS.ErrnoException) => reject(e.code === "EADDRINUSE" ? new CliError(inUse()) : e));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
  });
}

/** How long the room host may take to listen, after loading every room module. */
const START_TIMEOUT = 30_000;

export interface DevServer {
  url: string;
  /** The project URL its rooms are under, such as `http://127.0.0.1:7350/my-game/`. */
  project: string;
  /**
   * The signing key the room host generated in .irt/data/signing-key, which verifies player
   * tokens as a project's signing key does; undefined with IRT_SIGNING_KEYS set.
   */
  signingKey: string | undefined;
  /** Rebuilds the room and site and restarts the room host, as a change to the room's files does. */
  reload(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Runs the project locally: irt-room-host in local mode on a build directory staged in
 * .irt/dev/build, serving every room type and the site on one port with room state in
 * .irt/data, and its URL in .irt/dev/url while it runs. Rebuilds and restarts it on changes to
 * the room's files and irt.config.ts, which it reloads, and rebuilds only the site, leaving rooms
 * running, on other changes the site build may read. With `reset`, the first room host it
 * starts deletes every room in .irt/data.
 */
export async function dev(io: Io, root: string, config: IrtConfig, port: number, watchFiles = true, reset = false): Promise<DevServer> {
  const build = join(root, ".irt", "dev", "build");
  const urlFile = join(root, ".irt", "dev", "url");
  const pidFile = join(root, ".irt", "dev", "pid");
  const bin = roomHostBin();
  await claimDev(root, pidFile);
  let url = "";
  const ours = (file: string, content: string) => {
    try {
      return readFileSync(file, "utf8") === content;
    } catch {
      return false;
    }
  };
  const heartbeat = setInterval(() => {
    if (!ours(pidFile, String(process.pid))) return;
    const now = new Date();
    try {
      utimesSync(pidFile, now, now);
    } catch {
      // Removed meanwhile.
    }
  }, HEARTBEAT);
  heartbeat.unref();
  // Another irt dev may have taken the files over, as after this one stopped answering.
  const release = () => {
    clearInterval(heartbeat);
    if (url && ours(urlFile, url)) rmSync(urlFile, { force: true });
    if (ours(pidFile, String(process.pid))) rmSync(pidFile, { force: true });
  };
  // The port asked for; `port` becomes the one bound, which differs for 0.
  const asked = port;
  let child: ChildProcess | undefined;
  let project = "";
  let inputs = new Set<string>();
  let livekit: LocalLiveKit | undefined;
  let livekitFailed = false;
  let webhooksShown = false;
  let warnedVoice: string | undefined;
  let signingKey: string | undefined;

  const stop = async () => {
    const c = child;
    child = undefined;
    if (!c || c.exitCode !== null || c.signalCode !== null) return;
    await new Promise<void>((done) => {
      c.once("exit", () => done());
      c.kill();
    });
  };

  // A rebuild stages here and replaces the build only once it has worked, so a room host still
  // running the last good build keeps serving its site.
  const staging = join(root, ".irt", "dev", "build.next");
  const start = async () => {
    rmSync(staging, { recursive: true, force: true });
    const bundled = await bundleRooms(root, config, join(staging, "room"), (line) => io.err(line));
    if (!child) await portFree(port, pidFile);
    stageSite(root, config, join(staging, "site"));
    // Without standard types' schema hashes, which the room host doesn't read.
    const types = Object.fromEntries(
      Object.entries(roomTypes(config)).map(([name, t]) => {
        if (t.native) return [name, lobbyManifest(t)];
        const { room, ...settings } = t;
        return [name, { entry: `${name}.mjs`, ...settings }];
      }),
    );
    const manifest = { format: 2, sdk: SDK_VERSION, project: config.project, site: siteManifest(config), settings: config.settings, types };
    const modules = Object.fromEntries(Object.entries(roomTypes(config)).flatMap(([name, t]) => (t.native ? [] : [[name, join(staging, "room", `${name}.mjs`)]])));
    const voice = voiceWarning(config.settings?.voice?.enabled === true, voiceTypes(modules));
    // Said once, not on every rebuild that keeps it.
    if (voice && voice !== warnedVoice) io.err(`irt dev: ${voice}`);
    warnedVoice = voice;
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, "irt-build.json"), JSON.stringify(manifest, null, 2));
    inputs = new Set([...bundled, join(root, CONFIG)]);
    // Started on the first build with voice on, and kept across rebuilds; a failure isn't
    // retried, so a failed download doesn't repeat on every save.
    if (config.settings?.voice?.enabled && io.env.IRT_LIVEKIT_URL === undefined && !livekit && !livekitFailed) {
      try {
        // The ports after irt dev's own, so one block of four holds every port it opens.
        livekit = await startLiveKit(io, asked === 0 ? 0 : asked + 1);
        io.out(`irt dev: LiveKit for voice at ${livekit.url}, with RTC on TCP ${livekit.rtc.tcp} and UDP ${livekit.rtc.udp}`);
      } catch (e) {
        livekitFailed = true;
        io.err(`irt dev: voice is off locally: ${(e as Error).message}`);
      }
    }
    await stop();
    rmSync(build, { recursive: true, force: true });
    renameSync(staging, build);
    // Again once the old room host is gone, so a port taken meanwhile says so rather than failing to listen.
    await portFree(port, pidFile);
    const data = join(root, ".irt", "data");
    const env: Record<string, string | undefined> = { ...process.env, IRT_PORT: String(port), IRT_DATA: data, IRT_INSPECTOR: "1", IRT_EXIT_WITH_STDIN: "1" };
    if (livekit) Object.assign(env, { IRT_LIVEKIT_URL: livekit.url, IRT_LIVEKIT_KEY: "devkey", IRT_LIVEKIT_SECRET: "secret" });
    // The build directory brings its own settings and site.
    for (const k of ["IRT_SETTINGS", "IRT_SITE", "IRT_CROSS_ORIGIN_ISOLATED", "IRT_ROOM_HOST_SOCKET"]) delete env[k];
    // Only the first room host resets, or every rebuild would delete the rooms again.
    if (reset) env.IRT_RESET = "1";
    else delete env.IRT_RESET;
    reset = false;
    const c = spawn(process.execPath, [bin, build], { cwd: root, stdio: ["pipe", "pipe", "pipe"], env });
    child = c;
    eachLine(c.stderr!, (line) => {
      if (line) io.err(shown(line, parse(line)));
    });
    let listened = () => {};
    url = await new Promise<string>((resolve, reject) => {
      // The room host loads every room module before it listens; one that never finishes, such
      // as one in a loop at its top level, would otherwise leave irt dev waiting with no word.
      const late = setTimeout(() => {
        c.kill();
        reject(new CliError(`the room host didn't start in ${START_TIMEOUT / 1000} s; a room module may be stuck loading`));
      }, START_TIMEOUT);
      eachLine(c.stdout!, (line) => {
        const m = parse(line);
        // irt dev says itself when it listens and restarts. The generated signing key's line is
        // for a self-hosted room host's operator.
        if (m?.msg === "listening" && typeof m.url === "string") {
          clearTimeout(late);
          resolve(m.url);
        } else if (m?.msg === "sending webhooks") {
          // Said once, not again at each restart.
          if (!webhooksShown) io.out(`irt dev: webhooks go to ${m.url}${typeof m.secret === "string" ? `, signed with ${m.secret}` : ""}`);
          webhooksShown = true;
        } else if (line && m?.msg !== "draining" && m?.signingKey === undefined) io.out(shown(line, m));
      });
      const early = (code: number | null, signal: NodeJS.Signals | null) => {
        clearTimeout(late);
        if (child === c) child = undefined;
        reject(new CliError(`irt-room-host exited with ${code ?? signal} before listening; see its errors above`));
      };
      c.once("exit", early);
      listened = () => c.off("exit", early);
    });
    listened();
    // Without IRT_SIGNING_KEYS the room host generated the key before it listened, as self-hosted.
    signingKey = env.IRT_SIGNING_KEYS === undefined ? readFileSync(join(data, "signing-key"), "utf8").trim() : undefined;
    port = Number(new URL(url).port);
    project = projectUrl(url, config.project);
    // @irtio/playtest resolves a page's path against it.
    writeFileSync(urlFile, url);
    const started = Date.now();
    // stop() clears `child` first, so an exit it didn't ask for still finds this one there.
    c.once("exit", (code, signal) => {
      if (child !== c) return;
      child = undefined;
      const how = `irt dev: the room host exited ${code === null ? `on ${signal}` : `with code ${code}`}`;
      if (Date.now() - started < RESTART_AFTER) {
        const next = watchFiles ? "save a file or restart irt dev" : "restart irt dev";
        io.err(`${how} ${Math.round((Date.now() - started) / 1000)} s after starting, so it isn't restarted; see its errors above, then ${next}`);
        return;
      }
      io.err(`${how}; restarting it`);
      void rebuild(true);
    });
  };
  try {
    await start();
  } catch (e) {
    await livekit?.close();
    release();
    throw e;
  }
  // If irt dev exits without stopping them, by a throw or with the test runner that called
  // dev(), the room host and LiveKit would otherwise keep running and keep their ports.
  const orphaned = () => {
    child?.kill();
    livekit?.kill();
    release();
  };
  process.on("exit", orphaned);

  // Names here use forward slashes, which normalize and the watcher don't give on Windows.
  const siteSrc = () => (config.site ? normalize(config.site.dir).replaceAll("\\", "/").replace(/\/+$/, "") : undefined);
  const siteOut = () => (config.site?.build ? siteSrc() : undefined);
  // Without site.watch, a site build command could read any file, so with one every file the
  // watcher sees counts except Markdown, what tests and tools write and files git ignores, which
  // builds rarely read. A project git ignores as a whole, such as one in a parent repository's
  // scratch folder, would then never rebuild, so there git isn't asked. Without a command, only
  // the room's own files and the site's directory can change the build.
  const askGit = !gitIgnored(root, CONFIG);
  const relevant = (name: string, path: string) => {
    if (inputs.has(path)) return true;
    const site = config.site;
    if (site?.watch) return site.watch.some((glob) => watchGlobs(glob).some((g) => matchesGlob(name, g)));
    if (site?.build !== undefined) {
      if (/\.md$/i.test(name) || name.split("/").some((part) => OUTPUT_DIRS.includes(part))) return false;
      return !(askGit && gitIgnored(root, name));
    }
    const src = siteSrc();
    return src !== undefined && (name === src || name.startsWith(`${src}/`));
  };
  // The room host serves the site's files from disk on each request, so the site can change
  // under it while its rooms keep running.
  const restageSite = () => {
    const next = join(build, "site.next");
    rmSync(next, { recursive: true, force: true });
    stageSite(root, config, next);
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
        // With no room host running, as after one exited, any change starts one.
        room ||= !child;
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
  const fileChanged = (file: string | null) => {
    const name = file?.replaceAll("\\", "/");
    if (!name || ignored(name, siteOut())) return;
    // A file that's gone matters only if the room imported it. Writes to a deleted file
    // still open, such as a log, keep reporting its old name.
    const path = join(root, name);
    if (!existsSync(path) && !inputs.has(path)) return;
    // A site rebuild already due needs no more files, and asking git for each of a burst,
    // such as a branch switch, would block the event loop.
    if (changed !== undefined && !inputs.has(path)) return;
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
  };
  let watcher: { close(): void } | undefined;
  let polling = false;
  const skip = (name: string) => ignored(name, siteOut());
  // Watching fails where other programs have used up the system's watches, as on a shared box,
  // and polling still picks up every change, only later and at more cost.
  const watchFailed = (e: NodeJS.ErrnoException) => {
    if (polling) return;
    polling = true;
    watcher?.close();
    io.err(`irt dev: ${watchError(e)}; checking for changes every second instead, or pass --no-watch to not check`);
    watcher = pollFiles(root, skip, fileChanged);
  };
  if (watchFiles && process.platform === "linux") {
    // A watch for each directory, which fails on its own when there are too many.
    const tree = watchTree(root, skip, fileChanged, watchFailed);
    if (!polling) watcher = tree;
  } else if (watchFiles) {
    // One watch for the whole tree on macOS and Windows.
    try {
      watcher = watch(root, { recursive: true }, (_event, file) => fileChanged(file)).on("error", watchFailed);
    } catch (e) {
      watchFailed(e as NodeJS.ErrnoException);
    }
  }

  return {
    get url() {
      return url;
    },
    get project() {
      return project;
    },
    get signingKey() {
      return signingKey;
    },
    reload,
    close: async () => {
      watcher?.close();
      clearTimeout(timer);
      await running;
      await stop();
      release();
      await livekit?.close();
      process.off("exit", orphaned);
    },
  };
}

/**
 * The project's irt dev as the URL it left in .irt/dev says: undefined when there's none, and
 * whether this project's irt dev answers there, which a URL left by an irt dev that was killed
 * outright, now another server's, doesn't. One listening on every interface is called on
 * loopback, since it answers only there.
 */
export async function findDev(root: string): Promise<{ url: string; running: boolean; project?: string; pid?: number } | undefined> {
  let url: URL;
  try {
    url = new URL(readFileSync(join(root, ".irt", "dev", "url"), "utf8").trim());
  } catch {
    return undefined;
  }
  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
  if (url.hostname === "[::]") url.hostname = "[::1]";
  const data = join(root, ".irt", "data");
  try {
    const res = await fetch(`${url.origin}/v1/dev/host`, { signal: AbortSignal.timeout(2000) });
    const host = res.ok ? ((await res.json()) as { dataDir?: unknown; project?: unknown }) : undefined;
    if (typeof host?.dataDir === "string" && samePath(host.dataDir, data)) {
      return { url: url.origin, running: true, project: typeof host.project === "string" ? host.project : undefined };
    }
  } catch {
    // Nothing listens there, or it isn't irt dev.
  }
  // A live process in .irt/dev/pid is irt dev not answering yet, as while it restarts its room host.
  return { url: url.origin, running: false, pid: runningDev(join(root, ".irt", "dev", "pid")) };
}

function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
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

/** A room as `irt logs` and `irt dev` show it: its ID, and its type unless that's the default. */
export function roomLabel(room: string, type: unknown): string {
  return typeof type === "string" && type !== DEFAULT_ROOM_TYPE ? `${room} (${type})` : room;
}

type HostLine =
  | { msg?: unknown; url?: unknown; secret?: unknown; signingKey?: unknown; room?: unknown; type?: unknown; console?: unknown; hook?: unknown; reason?: unknown; error?: unknown; blockedMs?: unknown }
  | undefined;

function parse(line: string): HostLine {
  if (!line.startsWith("{")) return undefined;
  try {
    return JSON.parse(line) as HostLine;
  } catch {
    return undefined;
  }
}

/**
 * A line of the room host's output as irt dev prints it: what room code printed follows its room,
 * and a room stopped by its code, or a room host stopped by a crash or a blocked event loop, is
 * said in words, naming the room and hook where the line does.
 */
function shown(line: string, m: HostLine): string {
  if (!m) return line;
  const room = typeof m.room === "string" ? `[${roomLabel(m.room, m.type)}] ` : "";
  const hook = typeof m.hook === "string" ? m.hook : "";
  if (room && typeof m.console === "string") {
    // The room host prints a room's stop in the room's context, so it arrives as the room's output.
    const inner = parse(m.console);
    return inner?.msg === "room stopped" ? shown(m.console, { ...inner, type: m.type }) : `${room}${m.console}`;
  }
  if (m.msg === "room stopped" && typeof m.reason === "string") return `${room}room stopped${hook ? ` in ${m.hook}` : ""}: ${m.reason}`;
  if (m.msg === "room host crashed" && typeof m.error === "string") return `${room}room host crashed: ${m.error}`;
  if (m.msg === "event loop blocked; exiting") {
    const ms = typeof m.blockedMs === "number" ? ` for ${(m.blockedMs / 1000).toFixed(1)} s` : "";
    if (!room && !hook) return `the room host's event loop was blocked${ms}, so it stopped`;
    return `${room}${hook || "room code"} blocked the event loop${ms}, so the room host stopped; look for a loop that never ends`;
  }
  return line;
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
