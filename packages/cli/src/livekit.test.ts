import { createServer, type Server } from "node:net";
import { describe, expect, it } from "vitest";
import type { Io } from "./api.js";
import { startLiveKit } from "./livekit.js";

const io = {} as Io;

async function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
}

describe("startLiveKit", () => {
  it("refuses a block of ports with one in use, naming it, before it looks for the server", async () => {
    const taken = createServer();
    const port = await listen(taken);
    try {
      await expect(startLiveKit(io, port)).rejects.toThrow(`TCP port ${port} is in use`);
    } finally {
      taken.close();
    }
  });

  it("refuses ports past 65535", async () => {
    await expect(startLiveKit(io, 65534)).rejects.toThrow("its ports would run past 65535 from 65534; pass a lower --port");
  });
});
