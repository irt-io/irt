import { spawn } from "node:child_process";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CDPSession } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Runner } from "../src/runner.js";
import { keysDown, sleep, startProject, until, within } from "./project.js";

let project: Awaited<ReturnType<typeof startProject>>;

beforeAll(async () => {
  project = await startProject();
});

afterAll(() => project?.close());

async function withRunner(opts: Partial<ConstructorParameters<typeof Runner>[0]>, fn: (r: Runner) => Promise<void>): Promise<void> {
  const r = new Runner({ root: project.root, module: "playtest/game.ts", ...opts });
  try {
    await fn(r);
  } finally {
    await within(r.close(), 15_000, "closing the runner");
  }
}

it("leaves a frozen page at once, and closes the runner", async () => {
  await withRunner({}, async (r) => {
    const { player } = await r.join({ url: "/?room=frozen-leave" });
    await r.do(player, { source: "while (true) {}", wait: false });
    await sleep(500);
    await within(r.leave(player), 5_000, "leaving a frozen page");
    const other = await r.join({ url: "/?room=frozen-close" });
    await r.do(other.player, { source: "while (true) {}", wait: false });
    await sleep(500);
  });
});

it("exits when stdin closes with a frozen page open", async () => {
  const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
  const child = spawn(process.execPath, [bin, "mcp"], { cwd: project.root, stdio: ["pipe", "pipe", "ignore"] });
  const replies = new Map<number, (v: unknown) => void>();
  let buf = "";
  child.stdout!.on("data", (d) => {
    buf += d;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      replies.get(m.id)?.(m);
    }
  });
  let id = 0;
  const call = (method: string, params: unknown) =>
    new Promise((done) => {
      replies.set(++id, done);
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  await call("tools/call", { name: "play_join", arguments: { url: "/?room=frozen-stdin" } });
  await call("tools/call", { name: "play_do", arguments: { player: "p1", source: "while (true) {}", wait: false } });
  await sleep(500);
  // Only stdin closes, as when the coding agent's client goes away; nothing sends a signal.
  child.stdin!.end();
  const pid = child.pid!;
  try {
    await until(() => !alive(pid), 15_000);
  } finally {
    child.kill("SIGKILL");
  }
  const children = await new Promise<string>((done) => {
    let out = "";
    spawn("pgrep", ["-P", String(pid)])
      .on("close", () => done(out))
      .stdout.on("data", (d) => (out += d));
  });
  expect(children.trim()).toBe("");
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

it("joins a page that navigates while joining, without a spurious error", async () => {
  await withRunner({}, async (r) => {
    const joined = await r.join({ url: "/?room=hop&hop" });
    expect(joined).toMatchObject({ room: "hop", describe: { me: { x: 100 } } });
    await sleep(500);
    expect((await r.listen(joined.player, 0)).events.filter((e) => e.type === "error")).toEqual([]);
    const { state } = await r.describe(joined.player);
    expect(state).toMatchObject({ connection: { room: "hop", readyState: "open" } });
  });
});

it("reports a frozen page whose reload doesn't join, without an unhandled rejection", async () => {
  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => rejections.push(e);
  process.on("unhandledRejection", onRejection);
  try {
    await withRunner({ watchdogMs: 2_000 }, async (r) => {
      const { player } = await r.join({ url: "/?room=frozen-nojoin" });
      await r.do(player, { source: "sessionStorage.setItem('failJoin', '1'); while (true) {}", wait: false });
      let errors: string[] = [];
      await until(async () => {
        errors.push(...(await r.listen(player, 0)).events.filter((e) => e.type === "error").map((e) => String(e.message)));
        return errors.some((m) => m.includes("join refused"));
      }, 20_000);
      await sleep(500);
      expect(errors.some((m) => m.startsWith("the page didn't answer for 2 s"))).toBe(true);
    });
  } finally {
    process.off("unhandledRejection", onRejection);
  }
  expect(rejections).toEqual([]);
});

it("picks up a module that failed its first bundle once it's fixed, through a file it first imports then", async () => {
  const path = join(project.root, "playtest", "late.ts");
  const good = readFileSync(join(project.root, "playtest", "game.ts"), "utf8");
  writeFileSync(path, `import { extra } from "./extra.js";\n${good.replace('description: "Says hey"', "description: extra")}`);
  await withRunner({ module: "playtest/late.ts" }, async (r) => {
    const joined = await r.join({ url: "/?room=late" });
    expect(joined.module).toMatch(/^the playtest module failed to bundle: .*late\.ts:1:\d+: Could not resolve "\.\/extra\.js"/);
    writeFileSync(join(project.root, "playtest", "extra.ts"), 'export const extra = "Says hey, from extra";\n');
    await until(async () => (await r.listen(joined.player, 0)).events.some((e) => e.type === "module" && e.error === undefined));
    expect((await r.catalog(joined.player)).commands).toMatchObject({ shout: { description: "Says hey, from extra" } });
    writeFileSync(join(project.root, "playtest", "extra.ts"), 'export const extra = "Says hey, again";\n');
    await until(async () => (await r.listen(joined.player, 0)).events.some((e) => e.type === "module"));
    expect((await r.catalog(joined.player)).commands).toMatchObject({ shout: { description: "Says hey, again" } });
  });
});

it("opens a crashed page again and ends a command waiting on it", async () => {
  await withRunner({}, async (r) => {
    const { player } = await r.join({ url: "/?room=crash" });
    const waiting = r.do(player, { source: "await ctx.wait(20000)" });
    await sleep(300);
    const cdp = (r as unknown as { players: Map<string, { cdp: CDPSession }> }).players.get(player)!.cdp;
    void cdp.send("Page.crash").catch(() => {});
    expect(await within(waiting, 15_000, "the command on the crashed page")).toMatchObject({ error: expect.stringContaining("crashed") });
    await until(async () => {
      const { state } = await r.describe(player).catch(() => ({ state: undefined }));
      return (state as { connection?: { readyState: string } } | undefined)?.connection?.readyState === "open";
    }, 20_000);
    expect((await r.listen(player, 0)).events.find((e) => e.type === "error")).toMatchObject({ message: expect.stringContaining("crashed") });
  });
});

it("releases keys held when a page froze, so the next press isn't a repeat", async () => {
  await withRunner({ watchdogMs: 2_000 }, async (r) => {
    const { player } = await r.join({ url: "/?room=frozen-keys" });
    await r.do(player, { source: "ctx.page.hold('ArrowRight', 30000); await ctx.wait(300); while (true) {}", wait: false });
    await until(async () => (await r.listen(player, 0)).events.some((e) => e.type === "error"), 20_000);
    await r.do(player, { command: "hold", args: { keys: "ArrowRight", ms: 100 } });
    const log = (await r.do(player, { source: "return window.keyLog" })).result as string[];
    expect(log).toContain("dArrowRight");
    expect(log).not.toContain("dArrowRight*");
    expect(keysDown(log)).toEqual([]);
  });
});
