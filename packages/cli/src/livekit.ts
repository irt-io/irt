import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Io } from "./api.js";

/** The LiveKit server version production runs, which irt dev downloads. */
export const LIVEKIT_VERSION = "1.9.1";

// Checksums from the release's checksums.txt. LiveKit publishes no macOS build, so there
// irt dev runs the livekit-server Homebrew installs.
const RELEASES: Record<string, { file: string; sha256: string }> = {
  "linux-x64": { file: "linux_amd64.tar.gz", sha256: "430f011a587d267418230346d65f9a46e1e538c906faf40ad9bd2f7582a4fa1d" },
  "linux-arm64": { file: "linux_arm64.tar.gz", sha256: "3ea43521b51bbe6a535da203a80efd87122537e0ef5795793a7c3f199aefe68f" },
  "linux-arm": { file: "linux_armv7.tar.gz", sha256: "5737a06b6ad9ad7faa24c8e71333a0703f7e53c0329feb51535774db956d7d65" },
  "win32-x64": { file: "windows_amd64.zip", sha256: "8851b53a877bddb420a33ac87d43acbc206fa7514532443b669a055155aa956e" },
  "win32-arm64": { file: "windows_arm64.zip", sha256: "0292e56fa72e0259279c7e711b22dc1eb7f48272a2da612332688b995eb2272e" },
};

export interface LocalLiveKit {
  url: string;
  /** The ports of its RTC media, which browsers connect to beside `url`. */
  rtc: { tcp: number; udp: number };
  close(): Promise<void>;
  /** Stops it without waiting, for a process that's exiting. */
  kill(): void;
}

function cacheDir(io: Io): string {
  const base = io.env.XDG_CACHE_HOME ?? (process.platform === "win32" ? io.env.LOCALAPPDATA : undefined) ?? join(io.env.HOME ?? homedir(), ".cache");
  return join(base, "irt", "livekit", LIVEKIT_VERSION);
}

/** The path of a livekit-server binary, downloading this platform's release into the cache once. */
async function binary(io: Io): Promise<string> {
  const exe = process.platform === "win32" ? "livekit-server.exe" : "livekit-server";
  const release = RELEASES[`${process.platform}-${process.arch}`];
  if (!release) {
    if (spawnSync("livekit-server", ["--version"]).status === 0) return "livekit-server";
    const hint = process.platform === "darwin" ? "run `brew install livekit`" : `put livekit-server ${LIVEKIT_VERSION} on your PATH`;
    throw new Error(`LiveKit publishes no server for ${process.platform}-${process.arch}; ${hint} and restart irt dev`);
  }
  const dir = cacheDir(io);
  const bin = join(dir, exe);
  if (existsSync(bin)) return bin;

  const name = `livekit_${LIVEKIT_VERSION}_${release.file}`;
  io.out(`irt dev: downloading LiveKit ${LIVEKIT_VERSION} for voice into ${dir}`);
  const res = await fetch(`https://github.com/livekit/livekit/releases/download/v${LIVEKIT_VERSION}/${name}`);
  if (!res.ok) throw new Error(`downloading ${name} answered ${res.status}`);
  const archive = Buffer.from(await res.arrayBuffer());
  const sha256 = createHash("sha256").update(archive).digest("hex");
  if (sha256 !== release.sha256) throw new Error(`${name} has the checksum ${sha256}, not LiveKit's ${release.sha256}`);

  // Extracted beside the cache and renamed into place, so an interrupted download leaves no binary.
  const staging = `${dir}.partial`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  writeFileSync(join(staging, name), archive);
  // Windows 10 and later ship bsdtar as tar, which also reads zip. It's named by its path
  // there, since a shell from Git for Windows puts GNU tar first on PATH, which can't.
  const bsdtar = process.platform === "win32" ? join(io.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  const tar = spawnSync(bsdtar, ["-xf", name, exe], { cwd: staging, encoding: "utf8" });
  if (tar.status !== 0) throw new Error(`extracting ${name} failed: ${(tar.stderr || tar.error?.message || "").trim()}`);
  rmSync(join(staging, name));
  rmSync(dir, { recursive: true, force: true });
  renameSync(staging, dir);
  return bin;
}

const HELD = "perhaps by a livekit-server an earlier irt dev left running; stop it or pass --port, then restart irt dev";

async function freeTcpPort(port = 0, host?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", (e: NodeJS.ErrnoException) => reject(e.code === "EADDRINUSE" ? new Error(`TCP port ${port} is in use, ${HELD}`) : e));
    s.listen(port, host, () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

async function freeUdpPort(port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createSocket("udp4");
    s.once("error", (e: NodeJS.ErrnoException) => reject(e.code === "EADDRINUSE" ? new Error(`UDP port ${port} is in use, ${HELD}`) : e));
    s.bind(port, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/**
 * Runs LiveKit's server in dev mode with the keys `devkey` and `secret`, which the room host
 * signs voice tokens with by default. It offers only loopback candidates, so voice works for
 * browsers on this machine. It takes the ports from `base`: signalling on `base`, RTC on TCP
 * `base + 1` and UDP `base + 2`, or free ones for a `base` of 0.
 */
export async function startLiveKit(io: Io, base = 0): Promise<LocalLiveKit> {
  if (base + 2 > 65535) throw new Error(`its ports would run past 65535 from ${base}; pass a lower --port`);
  const at = (n: number) => (base === 0 ? 0 : base + n);
  // RTC TCP binds every interface, IPv6 too, which LiveKit can't narrow, so it's checked there.
  const [port, tcpPort, udpPort] = [await freeTcpPort(at(0), "127.0.0.1"), await freeTcpPort(at(1)), await freeUdpPort(at(2))];
  const bin = await binary(io);
  const config = `
port: ${port}
bind_addresses: ["127.0.0.1"]
rtc:
  tcp_port: ${tcpPort}
  udp_port: ${udpPort}
  node_ip: 127.0.0.1
  use_external_ip: false
  enable_loopback_candidate: true
  ips:
    includes: ["127.0.0.1/32"]
keys:
  devkey: secret
logging:
  level: warn
`;
  const child: ChildProcess = spawn(bin, ["--config-body", config], { stdio: ["ignore", "ignore", "pipe"] });
  let exited: string | undefined;
  child.once("exit", (code, signal) => (exited = String(code ?? signal)));
  child.once("error", (e) => (exited = e.message));
  let stderr = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (d: string) => (stderr = (stderr + d).slice(-2000)));

  const url = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (exited !== undefined) throw new Error(`livekit-server exited with ${exited}: ${stderr.trim()}`);
    if (await fetch(url, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false)) break;
    if (Date.now() > deadline) {
      child.kill();
      throw new Error(`livekit-server didn't answer on ${url} within 15 seconds`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  // Before it answers, its output only explains a failed start; after, it shows a crash.
  child.stderr!.on("data", (d: string) => {
    for (const line of d.split("\n")) if (line) io.err(`[livekit] ${line}`);
  });

  return {
    url: `ws://127.0.0.1:${port}`,
    rtc: { tcp: tcpPort, udp: udpPort },
    close: () =>
      new Promise<void>((done) => {
        if (child.exitCode !== null || child.signalCode !== null) return done();
        child.once("exit", () => done());
        child.kill();
      }),
    kill: () => child.kill(),
  };
}
