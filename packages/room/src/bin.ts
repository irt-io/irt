#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { ConfigError, type HostConfig, hostConfig } from "./config.js";
import type { RoomTypes } from "./host.js";
import type { LocalRoomType } from "./local.js";
import { tagOutput } from "./output.js";
import type { RoomDefinition } from "./room.js";
import { startLocalServer } from "./server.js";
import { runRoomHost, startWatchdog } from "./socket.js";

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

tagOutput(config.socket !== undefined);
if (config.socket !== undefined) {
  startWatchdog();
  // The host daemon runs native types in the build's native room host, not here.
  const types: RoomTypes = {};
  for (const [name, t] of Object.entries(config.types)) if (t.module !== undefined) types[name] = () => load(t.module);
  runRoomHost(types, config.socket, config.build).then(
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
      rooms[name] = t.native ? { native: true, schema: t.schema, tickRate: t.tickRate, ...(t.lobby && { lobby: t.lobby }), ...settings } : { room: await load(t.module), ...settings };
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
  console.log(JSON.stringify({ level: "info", msg: "listening", url: server.url }));
}
