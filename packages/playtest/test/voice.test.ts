import { execFileSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { type AddressInfo, createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Runner } from "../src/runner.js";
import { IMAGE, LABEL } from "./docker.js";
import { shellSpeech, startProject, until } from "./project.js";

function docker(): boolean {
  try {
    execFileSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function freePort(udp = false): Promise<number> {
  if (udp) {
    const socket = createSocket("udp4");
    await new Promise<void>((r) => socket.bind(0, "127.0.0.1", r));
    const { port } = socket.address();
    await new Promise<void>((r) => socket.close(() => r()));
    return port;
  }
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  await new Promise((r) => server.close(r));
  return port;
}

/**
 * Starts a LiveKit server of its own on free ports, so a LiveKit already on the machine and other
 * runs' are left alone. A port taken between choosing and binding it shows as a container that
 * exits or a server that doesn't answer as LiveKit, and the ports are chosen again.
 */
async function startLiveKit(container: string): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    const [port, tcp, udp] = [await freePort(), await freePort(), await freePort(true)];
    const config = [
      `port: ${port}`,
      'bind_addresses: ["127.0.0.1"]',
      "rtc:",
      `  tcp_port: ${tcp}`,
      `  udp_port: ${udp}`,
      "  node_ip: 127.0.0.1",
      "  use_external_ip: false",
      "  enable_loopback_candidate: true",
      "  ips:",
      '    includes: ["127.0.0.1/32"]',
      "keys:",
      "  devkey: secret",
    ].join("\n");
    execFileSync("docker", ["run", "-d", "--name", container, "--label", LABEL, "--label", `${LABEL}-pid=${process.pid}`, "--network", "host", "-e", `LIVEKIT_CONFIG=${config}`, IMAGE], { stdio: "ignore" });
    const running = () => execFileSync("docker", ["inspect", "-f", "{{.State.Running}}", container], { encoding: "utf8" }).trim() === "true";
    try {
      await until(async () => {
        if (!running()) throw new Error("LiveKit's container exited");
        const r = await fetch(`http://127.0.0.1:${port}/`).catch(() => undefined);
        return r?.ok === true && (await r.text()).trim() === "OK";
      }, 20_000);
      return port;
    } catch (e) {
      execFileSync("docker", ["rm", "-f", container], { stdio: "ignore" });
      if (attempt === 3) throw e;
    }
  }
}

const available = docker();

// In CI the voice test must run: the runners have Docker and the image.
it.runIf(!available && process.env.CI)("has Docker and livekit/livekit-server:v1.9.1 in CI", () => {
  throw new Error(`the voice test needs Docker with ${IMAGE} pulled, which CI's runners have`);
});

describe.skipIf(!available)("voice through a real LiveKit (skipped without Docker and livekit/livekit-server:v1.9.1)", () => {
  const container = `${LABEL}-${process.pid}-${Date.now()}`;
  let project: Awaited<ReturnType<typeof startProject>>;
  let runner: Runner;

  beforeAll(async () => {
    const port = await startLiveKit(container);
    // irt dev passes its environment to the room host, which grants voice tokens for this server.
    process.env.IRT_LIVEKIT_URL = `ws://127.0.0.1:${port}`;
    project = await startProject({ voice: { enabled: true } });
    runner = new Runner({ root: project.root, module: "playtest/game.ts", speech: shellSpeech });
  }, 120_000);

  afterAll(async () => {
    try {
      await runner?.close();
      await project?.close();
    } finally {
      execFileSync("docker", ["rm", "-f", container], { stdio: "ignore" });
    }
  });

  it("hears another playtest player's play_say, both ways at once, as 16 kHz audio", async () => {
    const p1 = await runner.join({ url: "/?room=voice&voice&mic" });
    const p2 = await runner.join({ url: "/?room=voice&voice&mic" });
    for (const p of [p1, p2]) {
      await until(async () => ((await runner.describe(p.player)).state as { voice?: { microphone: string; hearing: string[] } }).voice?.hearing.length === 1, 30_000);
      await until(async () => ((await runner.describe(p.player)).state as { voice?: { microphone: string } }).voice?.microphone === "on", 30_000);
    }
    // 60 ms of tone a character from the fake speak engine: 1.2 s and 0.6 s.
    const said = await Promise.all([runner.sayAsPlayer(p2.player, "a line from p2"), runner.sayAsPlayer(p1.player, "from p1 ")]);
    expect(said).toEqual([{ spoken: true }, { spoken: true }]);
    const heardBy = async (p: { player: string }) => {
      let speech: { player: string; text: string } | undefined;
      await until(async () => {
        speech ??= (await runner.listen(p.player, 5)).events.find((e) => e.type === "speech") as typeof speech;
        return speech !== undefined;
      }, 30_000);
      return speech!;
    };
    const [at1, at2] = await Promise.all([heardBy(p1), heardBy(p2)]);
    const parse = (text: string) => {
      const m = /^rate (\d+) seconds ([\d.]+) rms ([\d.]+)$/.exec(text);
      expect(m, text).not.toBeNull();
      return { rate: Number(m![1]), seconds: Number(m![2]), rms: Number(m![3]) };
    };
    expect(at1.player).toBe(p2.playerId);
    expect(at2.player).toBe(p1.playerId);
    const [from2, from1] = [parse(at1.text), parse(at2.text)];
    for (const h of [from2, from1]) {
      expect(h.rate).toBe(16_000);
      expect(h.rms).toBeGreaterThan(0.05);
    }
    // The tone, plus the 300 ms before it and up to 700 ms of silence after.
    expect(from2.seconds).toBeGreaterThan(1.1);
    expect(from2.seconds).toBeLessThan(2.5);
    expect(from1.seconds).toBeGreaterThan(0.5);
    expect(from1.seconds).toBeLessThan(1.9);

    // A line from code in the page waits for the coding agent's, even one still being synthesised.
    const agent = runner.sayAsPlayer(p1.player, "slowly said");
    const agentDone = agent.then(() => Date.now());
    await runner.do(p1.player, { source: "ctx.say('code'); await ctx.wait(100);" });
    expect(await agent).toEqual({ spoken: true });
    let saidEvent: Record<string, unknown> | undefined;
    await until(async () => {
      saidEvent ??= (await runner.listen(p1.player, 0)).events.find((e) => e.type === "said");
      return saidEvent !== undefined;
    }, 15_000);
    expect(saidEvent).toMatchObject({ from: "sent code", text: "code.", spoken: true });
    expect(Date.parse(saidEvent!.at as string)).toBeGreaterThanOrEqual(await agentDone);
    expect(saidEvent).not.toHaveProperty("cut");
  }, 120_000);
});
