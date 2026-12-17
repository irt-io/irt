#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { ConfigError, type HostConfig, hostConfig } from "./config.js";
import type { RoomTypes } from "./host.js";
import type { LocalRoomType } from "./local.js";
import { roomOutput, tagOutput } from "./output.js";
import type { RoomDefinition } from "./room.js";
import { startLocalServer } from "./server.js";
import { runRoomHost, startWatchdog } from "./socket.js";
import { webhookSecret } from "./webhooks.js";

/** How long irt dev's room host waits for a room module to load, as irt dev's own checks do. */
const LOAD_TIMEOUT = 15_000;

/** How long a drain waits for rooms to save, under the 10 seconds docker stop and systemd give. */
const DRAIN_TIMEOUT = 8000;

let config: HostConfig;
try {
  config = hostConfig(process.argv.slice(2), process.env);
} catch (e) {
  if (!(e instanceof ConfigError)) throw e;
  console.error(e.message);
  process.exit(2);
}
async function load(module: string): Promise<RoomDefinition<any, any, any, any>> {
  const room = (await import(pathToFileURL(module).href)).default;
  if (!room || typeof room !== "object") throw new Error(`${module} has no default export; export the result of defineRoom as default`);
  return room;
}

/** Loads as `load` does, failing when the module's top level is still waiting after LOAD_TIMEOUT. */
function loadInTime(module: string, type: string): Promise<RoomDefinition<any, any, any, any>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`room type ${type}'s module didn't finish loading in ${LOAD_TIMEOUT / 1000} s; look for an await at its top level that never ends`)), LOAD_TIMEOUT);
  });
  return Promise.race([load(module), late]).finally(() => clearTimeout(timer));
}

tagOutput(config.socket !== undefined);
// Node's own report is a line per stack frame, each logged and shown apart; one line keeps the
// crash one entry in the project's logs, which the host daemon also counts as an error. A throw
// from a room's timer or promise still has the room's context here, so the line names the room,
// as its own fields rather than as a line the room printed.
process.on("uncaughtException", (e) => {
  const at = roomOutput.getStore();
  const line = JSON.stringify({ level: "error", msg: "room host crashed", room: at?.room, type: at?.type, error: e instanceof Error ? (e.stack ?? String(e)) : String(e) });
  roomOutput.exit(() => console.error(line));
  process.exit(1);
});
if (config.socket !== undefined) {
  startWatchdog();
  // The host daemon runs native types in the build's native room host, not here.
  const types: RoomTypes = {};
  for (const [name, t] of Object.entries(config.types)) if (t.module !== undefined) types[name] = () => load(t.module);
  runRoomHost(types, config.socket, config.build, config.views).then(
    () => process.exit(0),
    (e) => {
      console.error(JSON.stringify({ level: "error", msg: "room host socket failed", error: String(e) }));
      process.exit(1);
    },
  );
} else {
  const rooms: Record<string, LocalRoomType> = {};
  for (const [name, t] of Object.entries(config.types)) {
    const settings = { size: t.size, maxPlayers: t.maxPlayers, retention: t.retention };
    try {
      rooms[name] = t.native ? { native: true, schema: t.schema, tickRate: t.tickRate, ...(t.lobby && { lobby: t.lobby }), ...settings } : { room: await loadInTime(t.module, name), ...settings };
    } catch (e) {
      console.error((e as Error).message);
      process.exit(2);
    }
  }
  const server = await startLocalServer({ rooms, ...config.server });
  // From here, not from the start: creating data.sqlite on a busy disk can block for longer than the watchdog allows.
  startWatchdog();
  let draining = false;
  const drain = () => {
    // A second Ctrl-C gives up on the drain.
    if (draining) process.exit(1);
    draining = true;
    console.log(JSON.stringify({ level: "info", msg: "draining" }));
    void server.drain(DRAIN_TIMEOUT).then(() => process.exit(0));
  };
  process.on("SIGTERM", drain);
  process.on("SIGINT", drain);
  // A parent killed outright, as Windows ends a process, runs no exit handler of its own, but
  // its end of the pipe still closes.
  if (config.exitWithStdin) {
    process.stdin.once("close", () => draining || drain());
    process.stdin.resume();
  }
  const webhook = config.server.webhook;
  // A generated secret is printed so the backend can be given it; one from the environment is the operator's already.
  if (webhook) console.log(JSON.stringify({ level: "info", msg: "sending webhooks", url: webhook.url, ...(webhook.secret === undefined && { secret: webhookSecret(config.server.dataDir) }) }));
  console.log(JSON.stringify({ level: "info", msg: "listening", url: server.url }));
  if (server.signingKeyFile) {
    const msg = "player tokens are verified with a generated signing key: sign them with its text as playerToken()'s key, or set IRT_SIGNING_KEYS";
    console.log(JSON.stringify({ level: "info", msg, signingKey: server.signingKeyFile }));
  }
}
