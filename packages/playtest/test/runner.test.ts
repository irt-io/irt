import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Runner } from "../src/runner.js";
import { keysDown, shellSpeech, sleep, startProject, until, within } from "./project.js";

let project: Awaited<ReturnType<typeof startProject>>;
let runner: Runner;

beforeAll(async () => {
  project = await startProject();
  runner = new Runner({ root: project.root, module: "playtest/game.ts", speech: shellSpeech });
});

afterAll(async () => {
  await runner?.close();
  await project?.close();
});

afterEach(async () => {
  for (let i = 1; i <= 200; i++) await runner.leave(`p${i}`).catch(() => {});
});

describe("joining", () => {
  it("joins a page that connects by itself, and describes it with the module's kinds", async () => {
    const joined = await runner.join({ url: "/?room=join-a" });
    expect(joined.player).toMatch(/^p\d+$/);
    expect(joined.room).toBe("join-a");
    expect(joined.describe).toMatchObject({ me: { x: 100, y: 300 }, crates: [{ x: 300, open: false }, { x: 600, open: false }] });
  });
});

it("loads a module that imports one with a top-level await, as @irtio/physics loads Rapier", async () => {
  writeFileSync(join(project.root, "playtest", "loaded.ts"), "export const loaded = await Promise.resolve(42);\n");
  writeFileSync(
    join(project.root, "playtest", "awaits.ts"),
    'import { definePlaytest } from "@irtio/playtest";\nimport { loaded } from "./loaded.js";\nexport default definePlaytest({ describe: () => ({ loaded }) });\n',
  );
  const awaiting = new Runner({ root: project.root, module: "playtest/awaits.ts", speech: shellSpeech });
  try {
    const joined = await awaiting.join({ url: "/?room=join-tla" });
    expect(joined.module).toBeUndefined();
    expect(joined.describe).toMatchObject({ loaded: 42 });
  } finally {
    await awaiting.close();
  }
});

it("launches the Chromium it's given, and says how to fix a path that doesn't start", async () => {
  const given = new Runner({ root: project.root, module: "playtest/game.ts", speech: shellSpeech, chromium: (await import("playwright")).chromium.executablePath() });
  try {
    expect((await given.join({ url: "/?room=given-chromium" })).player).toBe("p1");
  } finally {
    await given.close();
  }
  const missing = new Runner({ root: project.root, module: "playtest/game.ts", speech: shellSpeech, chromium: "/nowhere/chrome" });
  try {
    await expect(missing.join({ url: "/?room=no-chromium" })).rejects.toThrow(/^can't start Chromium: .*; check the path \/nowhere\/chrome, given by --chromium or IRT_PLAYTEST_CHROMIUM/);
  } finally {
    await missing.close();
  }
});

it("joins a player whose module's describe throws, reporting the error in describe's place", async () => {
  writeFileSync(
    join(project.root, "playtest", "early.ts"),
    'import { definePlaytest } from "@irtio/playtest";\nexport default definePlaytest({ describe: (ctx) => (ctx.exposed as any).notThereYet.x });\n',
  );
  const early = new Runner({ root: project.root, module: "playtest/early.ts", speech: shellSpeech });
  try {
    const joined = await early.join({ url: "/?room=join-early" });
    expect(joined.player).toMatch(/^p\d+$/);
    expect(joined.describe).toMatch(/^describe failed: .*notThereYet|^describe failed: .*'x'/);
  } finally {
    await early.close();
  }
});

it("says a module that failed to bundle is why its join didn't run", async () => {
  writeFileSync(join(project.root, "playtest", "broken.ts"), "export default definePlaytest({\n");
  const broken = new Runner({ root: project.root, module: "playtest/broken.ts", speech: shellSpeech });
  try {
    await expect(broken.join({ url: "/?room=join-broken&menu" })).rejects.toThrow(/the playtest module's join didn't run, since the playtest module failed to bundle: /);
  } finally {
    await broken.close();
  }
}, 60_000);

it("runs the module's join through the game's menu, with trusted input", async () => {
  const joined = await runner.join({ url: "/?room=join-b&menu", name: "Robin" });
  expect(joined.describe).toMatchObject({ me: { x: 100 } });
  const { describe: d, state } = await runner.describe(joined.player);
  expect(d).toMatchObject({ heroes: [{ owner: joined.playerId }] });
  expect(state).toMatchObject({ connection: { room: "join-b", player: joined.playerId, readyState: "open" }, command: null, reflexes: [] });
});

it("reports players joining the room, to the queue and to the module's events", async () => {
  const first = await runner.join({ url: "/?room=presence" });
  const second = await runner.join({ url: "/?room=presence" });
  await new Promise((r) => setTimeout(r, 500));
  const { events } = await runner.listen(first.player, 0);
  expect(events.find((e) => e.type === "presence" && e.player === second.playerId)).toMatchObject({ room: "presence", joined: true });
  expect(events.find((e) => e.type === "emit" && e.name === "arrived")).toMatchObject({ from: "events", data: { player: second.playerId, joined: true } });
});

it("matches kinds by name, naming the kinds there are for one the page doesn't have", async () => {
  const { player } = await runner.join({ url: "/?room=kinds" });
  expect(await runner.do(player, { source: "return [...ctx.room.entities.all(ctx.kind('crate'))].length" })).toMatchObject({ result: 2 });
  expect(await runner.do(player, { source: "ctx.kind('goblin')" })).toMatchObject({ error: "the page's schema has no kind goblin; its kinds are hero, crate" });
});

it("refuses playtest calls from a frame other than the page's main frame", async () => {
  const { player } = await runner.join({ url: "/?room=frames" });
  const r = await runner.do(player, {
    source: `
      const frame = document.createElement("iframe");
      frame.src = "/nothing-here.txt";
      document.body.append(frame);
      await new Promise((r) => frame.addEventListener("load", r));
      try { await frame.contentWindow.__irtPlaytestCall("input", { action: "press", key: "t" }); return "allowed"; }
      catch (e) { return e.message; }
    `,
  });
  expect(r.result).toContain("playtest calls come only from the player's page's main frame");
});

it("runs a module command that moves the player, and returns its result with what describe changed", async () => {
  const { player } = await runner.join({ url: "/?room=walk" });
  const r = await runner.do(player, { command: "walkTo", args: { x: 200 } });
  expect(r).toMatchObject({ command: "walkTo", result: { x: expect.any(Number) }, describeChanges: { me: { y: 300 } } });
  expect(r.describeChanges).not.toHaveProperty("crates");
  expect(Math.abs((r.result as { x: number }).x - 200)).toBeLessThan(10);
});

it("returns only describe's changed fields from commands and listens, and the whole of it from describe", async () => {
  const { player } = await runner.join({ url: "/?room=changes" });
  expect(await runner.do(player, { source: "return 1" })).not.toHaveProperty("describeChanges");
  expect((await runner.listen(player, 0)).describeChanges).toBeUndefined();
  const toggled = async () => {
    const r = await runner.do(player, { command: "toggleCrate" });
    if (r.describeChanges !== undefined) return r.describeChanges;
    for (;;) {
      const { describeChanges } = await runner.listen(player, 0);
      if (describeChanges !== undefined) return describeChanges;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  expect(await toggled()).toEqual({ crates: [expect.objectContaining({ open: true }), expect.objectContaining({ open: false })] });
  expect((await runner.listen(player, 0)).describeChanges).toBeUndefined();
  expect((await runner.describe(player)).describe).toMatchObject({ me: { x: 100 }, crates: [{ open: true }, { open: false }] });
  expect(await toggled()).toEqual({ crates: [expect.objectContaining({ open: false }), expect.objectContaining({ open: false })] });
});

it("wakes when a notify is queued, leaving it for listen, and gives way to a newer wait", async () => {
  const { player } = await runner.join({ url: "/?room=wake" });
  const older = new AbortController();
  const replaced = runner.wake(player, older.signal);
  older.abort();
  expect(await replaced).toBe(`this wait for ${player} was replaced by a newer one; nothing to do`);
  const woken = runner.wake(player, new AbortController().signal);
  await runner.do(player, { source: "await ctx.wait(300); ctx.notify('your turn')" });
  expect(await woken).toContain(`${player} has 1 waiting; call play_listen for ${player} with timeout 0`);
  expect(await woken).toContain('notify: "your turn"');
  expect(await runner.wake(player, new AbortController().signal)).toContain("has 1 waiting");
  expect((await runner.listen(player, 0)).events).toContainEqual(expect.objectContaining({ type: "notify", texts: ["your turn"] }));
});

it("names a bad argument, and an unknown command with the ones there are", async () => {
  const { player } = await runner.join({ url: "/?room=args" });
  expect(await runner.do(player, { command: "walkTo", args: { x: "far" } })).toMatchObject({ error: 'walkTo\'s argument x is "far"; it must be a number' });
  expect(await runner.do(player, { command: "walkTo", args: { x: 1, y: 2 } })).toMatchObject({ error: "walkTo has no argument y; its arguments are x" });
  expect(await runner.do(player, { command: "walkTo" })).toMatchObject({ error: "walkTo needs argument x, a number" });
  expect(await runner.do(player, { command: "constructor" })).toMatchObject({ error: expect.stringMatching(/^there's no command constructor; /) });
  expect(await runner.do(player, { command: "fly" })).toMatchObject({ error: "there's no command fly; the commands are walkTo, toggleCrate, shout, click, press, type, hold, move" });
  expect(await runner.do(player, { source: "return (" })).toMatchObject({ error: expect.stringMatching(/^SyntaxError: /) });
  expect(await runner.do(player, { source: "throw new Error('nope')" })).toMatchObject({ error: "nope" });
});

it("aborts the running command when a new one starts", async () => {
  const { player } = await runner.join({ url: "/?room=replace" });
  const first = runner.do(player, { source: "await ctx.wait(20000); return 'finished'" });
  await new Promise((r) => setTimeout(r, 300));
  const second = await runner.do(player, { source: "return ctx.signal.aborted" });
  expect(await first).toMatchObject({ aborted: "a new command replaced it" });
  expect(second).toMatchObject({ result: false });
});

it("times a command out", async () => {
  const { player } = await runner.join({ url: "/?room=timeout" });
  expect(await runner.do(player, { source: "await ctx.wait(5000)", timeout: 300 })).toMatchObject({ timedOut: true, error: "timed out after 0.3 s" });
});

it("lets a reflex's claim interrupt a command's hold, and the command carries on after it", async () => {
  const { player } = await runner.join({ url: "/?room=claim" });
  await runner.reflex(player, {
    name: "opener",
    source: `
      let done = false;
      ctx.everyFrame(() => {
        if (done || ctx.signal.aborted) return;
        done = true;
        setTimeout(() => ctx.claim(async () => { await ctx.page.press("t"); ctx.emit("claimed"); }).then((ok) => ctx.emit("claim", { ok })), 300);
      });
    `,
  });
  const r = await runner.do(player, {
    source: `
      const started = performance.now();
      const first = await ctx.hold("ArrowRight", 3000);
      const second = await ctx.hold("ArrowRight", 200);
      return { first, second, ms: performance.now() - started };
    `,
  });
  expect(r).toMatchObject({ result: { first: { interrupted: true }, second: { interrupted: false } } });
  expect((r.result as { ms: number }).ms).toBeLessThan(2500);
  expect(r.describeChanges).toMatchObject({ crates: [{ open: true }, { open: false }] });
  const { events } = await runner.listen(player, 0);
  expect(events.filter((e) => e.type === "emit").map((e) => [e.name, e.data])).toEqual([
    ["claimed", undefined],
    ["claim", { ok: true }],
  ]);
});

it("refuses input from a reflex outside a claim, and skips a second claim at once", async () => {
  const { player } = await runner.join({ url: "/?room=claims" });
  await expect(runner.reflex(player, { name: "rude", source: "await ctx.page.press('t')" })).rejects.toThrow("rude is a reflex, which has the input only inside ctx.claim");
  const r = await runner.do(player, {
    source: `
      const results = [];
      const slow = ctx.claim(() => ctx.wait(500));
      results.push(await ctx.claim(() => {}));
      results.push(await slow);
      return results;
    `,
  });
  expect(r).toMatchObject({ result: [false, true] });
});

it("limits say and notify for each piece of code, merging what comes too soon", async () => {
  const { player } = await runner.join({ url: "/?room=limits" });
  await runner.do(player, {
    source: `
      ctx.say("goblin coming in with a club");
      ctx.say("goblin coming in, unarmed");
      ctx.say("goblin coming in with a bow");
      ctx.notify("first", { n: 1 });
      ctx.notify("second", { n: 2 });
      ctx.notify("third");
      await ctx.wait(2300);
    `,
  });
  // The merged notify waits out its 5 s gap, though the command has ended.
  await sleep(3_000);
  const { events } = await runner.listen(player, 0);
  const said = events.filter((e) => e.type === "said");
  expect(said.map((e) => e.lines)).toEqual([["goblin coming in with a club"], ["goblin coming in, unarmed", "goblin coming in with a bow"]]);
  expect(said[1]).toMatchObject({ text: "goblin coming in, unarmed. goblin coming in with a bow.", spoken: false });
  const notified = events.filter((e) => e.type === "notify");
  expect(notified.map((e) => [e.texts, e.data])).toEqual([
    [["first"], [{ n: 1 }]],
    [["second", "third"], [{ n: 2 }, null]],
  ]);
});

it("raises a gap to its floor, and keeps one code's gap from another's", async () => {
  const { player } = await runner.join({ url: "/?room=gaps" });
  await runner.reflex(player, { name: "slow", source: "ctx.say('a'); ctx.say('b');" });
  // 100 ms apart with a gap of 10 ms, raised to 500: merged into the next line allowed.
  await runner.do(player, { source: "ctx.say('1', { gap: 10 }); await ctx.wait(100); ctx.say('2', { gap: 10 }); await ctx.wait(100); ctx.say('3', { gap: 10 }); await ctx.wait(700);" });
  const { events } = await runner.listen(player, 0);
  const said = events.filter((e) => e.type === "said").map((e) => [e.from, e.lines]);
  expect(said).toEqual([
    ["slow", ["a"]],
    ["sent code", ["1"]],
    ["sent code", ["2", "3"]],
  ]);
});

it("limits a module command's lines as the code that ran it, and keeps the gap after the code ends", async () => {
  const { player } = await runner.join({ url: "/?room=nested-say" });
  await runner.do(player, { source: "await ctx.run('shout'); await ctx.run('shout'); await ctx.run('shout');" });
  expect((await runner.listen(player, 0)).events.filter((e) => e.type === "said").map((e) => [e.from, e.lines])).toEqual([["sent code", ["hey"]]]);
  await sleep(2_300);
  expect((await runner.listen(player, 0)).events.filter((e) => e.type === "said").map((e) => [e.from, e.lines])).toEqual([["sent code", ["hey", "hey"]]]);
});

it("ends a command whose result isn't JSON with an error saying so", async () => {
  const { player } = await runner.join({ url: "/?room=cyclic" });
  expect(await runner.do(player, { source: "const a = {}; a.self = a; return a", timeout: 3 })).toMatchObject({
    error: expect.stringMatching(/^the command's result can't be sent as JSON: /),
  });
});

it("releases every key a replaced or aborted command held", async () => {
  const { player } = await runner.join({ url: "/?room=keys" });
  // Many keys, so releasing them takes long enough for the next hold to start meanwhile.
  for (let i = 0; i < 3; i++) {
    await runner.do(player, { command: "hold", args: { keys: "q,w,e,r,y,u,i,o,p,s,ArrowRight", ms: 5000 }, wait: false });
    await runner.do(player, { command: "hold", args: { keys: "ArrowLeft", ms: 5000 }, wait: false });
    await runner.do(player, { source: "return 1" });
  }
  const log = async () => (await runner.do(player, { source: "return window.keyLog" })).result as string[];
  // Well inside the holds' 5 s, so a key nothing released still fails.
  await until(async () => keysDown(await log()).length === 0, 2000).catch(() => {});
  const keys = await log();
  expect(keys.filter((e) => e.startsWith("d"))).not.toEqual([]);
  expect(keysDown(keys)).toEqual([]);
});

it("caps a claim at 5 s, giving the input back to the command", async () => {
  const { player } = await runner.join({ url: "/?room=claim-cap" });
  await runner.reflex(player, { name: "greedy", source: "ctx.claim(() => ctx.wait(20000)).then((ok) => ctx.emit('claim ended', { ok }));" });
  const started = Date.now();
  const r = await runner.do(player, { source: "await ctx.page.press('t'); return 'pressed'" });
  expect(r).toMatchObject({ result: "pressed" });
  expect(Date.now() - started).toBeGreaterThan(4_500);
  expect(Date.now() - started).toBeLessThan(8_000);
  expect((await runner.listen(player, 0)).events.find((e) => e.name === "claim ended")).toMatchObject({ data: { ok: true } });
});

it("drops the oldest events past 200, keeping notifications, and counts what it dropped", async () => {
  const { player } = await runner.join({ url: "/?room=queue" });
  await runner.do(player, { source: "ctx.emit('first'); ctx.notify('keep me'); for (let i = 0; i < 210; i++) ctx.emit('n', i); await ctx.wait(500);" });
  const r = await runner.listen(player, 0);
  expect(r.events).toHaveLength(200);
  expect(r.dropped).toBe(12);
  expect(r.events[0]).toMatchObject({ type: "notify", texts: ["keep me"] });
  expect(r.events.some((e) => e.name === "first")).toBe(false);
  expect(r.events.slice(1).map((e) => e.data)).toEqual(Array.from({ length: 199 }, (_, i) => i + 11));
});

it("keeps a look's overlay out of screen watches' captures", async () => {
  const { player } = await runner.join({ url: "/?room=overlay" });
  // The grid's line at x = 100 crosses this region, magenta over the dark page.
  await runner.reflex(player, {
    name: "grid",
    source: `ctx.watchScreen({
      region: { x: 95, y: 60, width: 10, height: 10 },
      every: 50,
      test: (now) => ctx.pixels.count(now, (r, g, b) => r > 100 && b > 100 && g < 80),
      onMatch: (n) => ctx.emit("saw the overlay", n),
    });`,
  });
  for (let i = 0; i < 8; i++) await runner.look(player, { grid: true });
  await sleep(300);
  expect((await runner.listen(player, 0)).events.filter((e) => e.name === "saw the overlay")).toEqual([]);
});

it("wakes every waiting listen, and refuses a ninth player even when they join at once", async () => {
  const { player } = await runner.join({ url: "/?room=two-listens" });
  const a = runner.listen(player, 20_000);
  const b = runner.listen(player, 20_000);
  await runner.do(player, { source: "ctx.notify('both')" });
  const started = Date.now();
  await within(Promise.all([a, b]), 5_000, "two listens");
  expect(Date.now() - started).toBeLessThan(5_000);
  const results = await Promise.allSettled(Array.from({ length: 9 }, (_, i) => runner.join({ url: `/?room=rush-${i}` })));
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(7);
  expect(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason.message))).toEqual([
    "a runner has at most 8 players; play_leave one first",
    "a runner has at most 8 players; play_leave one first",
  ]);
});


it("ends a waiting listen at once on a notify, with a screenshot when asked", async () => {
  const { player } = await runner.join({ url: "/?room=notify" });
  const started = Date.now();
  const listening = runner.listen(player, 20_000);
  await runner.do(player, { source: "await ctx.wait(500); ctx.notify('look at this', { door: 'north' }, { look: true })", wait: false });
  const r = await listening;
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(r.events.find((e) => e.type === "notify")).toMatchObject({ texts: ["look at this"], data: [{ door: "north" }], image: "screenshot 1, after the text" });
  expect(jpegSize(r.images[0]!.data)).toEqual({ width: 960, height: 540 });
  // A listen that starts while a notify is queued returns at once.
  await runner.do(player, { source: "ctx.notify('again')" });
  const again = Date.now();
  expect((await runner.listen(player, 20_000)).events.some((e) => e.type === "notify")).toBe(true);
  expect(Date.now() - again).toBeLessThan(2_000);
});

it("reports a watch's changes once they've settled, with before and after", async () => {
  const { player } = await runner.join({ url: "/?room=watch" });
  await runner.reflex(player, {
    name: "crates",
    source: "ctx.watch(() => ctx.room.entities.all(ctx.kind('crate')), { settle: 300, ignore: ['x'], onChange: (c) => ctx.emit('changed', c) });",
  });
  await runner.do(player, { command: "toggleCrate" });
  await new Promise((r) => setTimeout(r, 1_000));
  const { events } = await runner.listen(player, 0);
  const changed = events.filter((e) => e.type === "emit" && e.name === "changed");
  expect(changed).toHaveLength(1);
  expect(changed[0]!.data).toEqual({ entered: [], left: [], changed: [{ id: expect.any(Number), kind: "crate", fields: { open: { before: false, after: true } } }] });
});

it("watches the screen and matches a DOM colour change", async () => {
  const { player } = await runner.join({ url: "/?room=screen" });
  await runner.reflex(player, {
    name: "swatch",
    source: `ctx.watchScreen({
      region: { x: 800, y: 20, width: 100, height: 100 },
      every: 100,
      test: (now) => ctx.pixels.meanColour(now).r > 200 && ctx.pixels.count(now, (r, g, b) => r > 200 && b < 50),
      onMatch: (n) => ctx.notify("the swatch went red", { pixels: n }),
    });`,
  });
  const { state } = await runner.describe(player);
  expect(state).toMatchObject({ screenWatches: [{ from: "swatch", every: 100, share: 100 }] });
  await runner.do(player, { command: "press", args: { key: "c" } });
  const r = await runner.listen(player, 10_000);
  expect(r.events.find((e) => e.type === "notify")).toMatchObject({ texts: ["the swatch went red"], data: [{ pixels: 10_000 }] });
});

it("shares 20 captures a second among a player's screen watches", async () => {
  const { player } = await runner.join({ url: "/?room=share" });
  const watch = (every: number) => `ctx.watchScreen({ region: { x: 0, y: 0, width: 10, height: 10 }, every: ${every}, test: () => false, onMatch: () => {} });`;
  await runner.reflex(player, { name: "fast", source: watch(50) + watch(50) });
  await runner.reflex(player, { name: "slow", source: watch(500) });
  const { state } = await runner.describe(player);
  expect((state as { screenWatches: unknown[] }).screenWatches).toMatchObject([
    { from: "fast", every: 50, share: 111 },
    { from: "fast", every: 50, share: 111 },
    { from: "slow", every: 500, share: 500 },
  ]);
  // The interval each really gets, which a capture's wait for a frame can make longer than its share.
  await new Promise((r) => setTimeout(r, 1_000));
  const later = (await runner.describe(player)).state as { screenWatches: { share: number; interval: number }[] };
  for (const w of later.screenWatches) expect(w.interval).toBeGreaterThanOrEqual(w.share * 0.8);
});

it("takes a JPEG of the page, scaled, with a grid and labels", async () => {
  const { player } = await runner.join({ url: "/?room=look" });
  expect(jpegSize(await runner.look(player, {}))).toEqual({ width: 960, height: 540 });
  expect(jpegSize(await runner.look(player, { width: 1280, grid: true, labels: true }))).toEqual({ width: 1280, height: 720 });
  expect(jpegSize(await runner.look(player, { width: 480 }))).toEqual({ width: 480, height: 270 });
  // The overlay is gone again.
  expect(await runner.do(player, { source: "return document.querySelectorAll('canvas').length" })).toMatchObject({ result: 1 });
});

it("drives the page's dev panel: lists, sets and presses its controls, and saves its room's state", async () => {
  const { player } = await runner.join({ url: "/?room=dev-panel&dev" });
  expect(await runner.dev(player, { action: "controls" })).toEqual({
    controls: [
      { key: "Speed", kind: "slider", min: 0, max: 10, step: 0.1, value: 2, default: 2 },
      { key: "Cheats/Turn the swatch red", kind: "button", text: "Paint" },
    ],
  });
  expect(await runner.dev(player, { action: "set", key: "Speed", value: 7 })).toMatchObject({ set: { key: "Speed", value: 7 } });
  await expect(runner.dev(player, { action: "set", key: "Speed", value: 70 })).rejects.toThrow("Speed doesn't take 70");
  await runner.dev(player, { action: "press", key: "Cheats/Turn the swatch red" });
  expect(await runner.do(player, { source: "return getComputedStyle(document.querySelector('#swatch')).backgroundColor" })).toMatchObject({ result: "rgb(255, 0, 0)" });
  expect(await runner.dev(player, { action: "save" })).toMatchObject({ save: { id: expect.stringMatching(/^\d{6}$/) } });
  // The dev server also autosaves a changed room every 10 s, which a slow run lives long enough for.
  const { saves } = ((await runner.dev(player, { action: "saves" })) as { saves: { saves: { auto: boolean }[] } }).saves;
  expect(saves.filter((s) => !s.auto)).toHaveLength(1);
  const { player: other } = await runner.join({ url: "/?room=no-panel" });
  await expect(runner.dev(other, { action: "controls" })).rejects.toThrow("the page has no dev panel");
});

it("reports the page's own errors", async () => {
  const { player } = await runner.join({ url: "/?room=errors" });
  await runner.do(player, { source: "setTimeout(() => { throw new Error('game broke'); }); console.error('also this'); await ctx.wait(100);" });
  const { events } = await runner.listen(player, 0);
  expect(events.filter((e) => e.type === "error").map((e) => e.message)).toEqual(["also this", "game broke"]);
});

it("stops a reflex that throws, with a reflex event", async () => {
  const { player } = await runner.join({ url: "/?room=throws" });
  await runner.reflex(player, { name: "bad", source: "let n = 0; ctx.everyFrame(() => { if (++n === 3) throw new Error('frame 3'); });" });
  await new Promise((r) => setTimeout(r, 500));
  const { events } = await runner.listen(player, 0);
  expect(events.find((e) => e.type === "reflex")).toMatchObject({ reflex: "bad", error: "frame 3" });
  expect((await runner.describe(player)).state).toMatchObject({ reflexes: [] });
});

/** The width and height in a JPEG's start-of-frame marker. */
function jpegSize(base64: string): { width: number; height: number } {
  const b = Buffer.from(base64, "base64");
  expect(b.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  for (let i = 2; i < b.length; ) {
    const marker = b[i + 1]!;
    const length = b.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xc3) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    i += 2 + length;
  }
  throw new Error("no start-of-frame marker");
}

it("reloads a frozen page and joins again as the same player, naming the code that was running", async () => {
  const quick = new Runner({ root: project.root, module: "playtest/game.ts", watchdogMs: 2_000 });
  try {
    const { player, playerId } = await quick.join({ url: "/?room=frozen" });
    await quick.reflex(player, { name: "idle", source: "ctx.everyFrame(() => {});" });
    const r = await quick.do(player, { source: "while (true) {}" });
    expect(r).toMatchObject({ error: "the page froze, so the runner reloaded it" });
    const { events } = await quick.listen(player, 0);
    expect(events.find((e) => e.type === "error")).toMatchObject({ message: expect.stringContaining("running then: command sent code, reflex idle") });
    const { describe: d, state } = await quick.describe(player);
    expect(state).toMatchObject({ connection: { player: playerId, readyState: "open" }, reflexes: [] });
    expect(d).toMatchObject({ me: { x: 100 } });
  } finally {
    await quick.close();
  }
});

it("injects the page runtime again when the page reloads itself, and joins again", async () => {
  const { player, playerId } = await runner.join({ url: "/?room=reload" });
  await runner.do(player, { source: "setTimeout(() => location.reload(), 50)" });
  await new Promise((r) => setTimeout(r, 1_500));
  const { state } = await runner.describe(player);
  expect(state).toMatchObject({ connection: { room: "reload", player: playerId } });
});

it("closes a player's page after its idle limit", async () => {
  const idle = new Runner({ root: project.root, module: "playtest/game.ts", idleMs: 500 });
  try {
    const { player } = await idle.join({ url: "/?room=idle" });
    await new Promise((r) => setTimeout(r, 1_000));
    await expect(idle.describe(player)).rejects.toThrow(`${player} is gone: closed after 0.5 s with no tool call for it; play_join opens a new player`);
  } finally {
    await idle.close();
  }
});

it("says when irt dev isn't running, and refuses a ninth player", async () => {
  const elsewhere = new Runner({ root: "/nonexistent", module: undefined });
  await expect(elsewhere.join({ url: "/" })).rejects.toThrow("irt dev isn't running in /nonexistent: start it with npx irt dev, or pass a full URL");
  const closed = createServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
  const port = (closed.address() as AddressInfo).port;
  await new Promise((r) => closed.close(r));
  await expect(elsewhere.join({ url: `http://127.0.0.1:${port}/` })).rejects.toThrow(`nothing answers at http://127.0.0.1:${port}; is irt dev running?`);
  await elsewhere.close();
  const players = await Promise.all(Array.from({ length: 8 }, (_, i) => runner.join({ url: `/?room=crowd-${i}` })));
  expect(players).toHaveLength(8);
  await expect(runner.join({ url: "/?room=crowd" })).rejects.toThrow("a runner has at most 8 players; play_leave one first");
});

it("refuses a URL that isn't http or https before opening a page", async () => {
  await expect(runner.join({ url: "file:///C:/Program%20Files/Git/" })).rejects.toThrow(
    "play_join opens a path on irt dev's site, such as /, or an http or https URL, not file:///C:/Program%20Files/Git/; a shell such as Git Bash turns / into a Windows path unless MSYS_NO_PATHCONV=1 is set",
  );
  await expect(runner.join({ url: "C:/Program Files/Git/" })).rejects.toThrow("not c:/Program%20Files/Git/; a shell such as Git Bash");
  await expect(runner.join({ url: "ftp://example.com/" })).rejects.toThrow("an http or https URL, not ftp://example.com/");
});

it("refuses a page that answers with an error status", async () => {
  const url = new URL("/no-such-page?room=missing", readFileSync(join(project.root, ".irt", "dev", "url"), "utf8").trim()).href;
  await expect(runner.join({ url: "/no-such-page?room=missing" })).rejects.toThrow(`${url} answered 404; play_join needs a page of the game`);
});

it("names the page and what the module's join was waiting for when it times out", async () => {
  const url = new URL("/main.js?menu", readFileSync(join(project.root, ".irt", "dev", "url"), "utf8").trim()).href;
  await expect(runner.join({ url: "/main.js?menu" })).rejects.toThrow(`the module's join failed on ${url}: ctx.page.fill timed out after 10 s waiting for #name`);
}, 30_000);

describe("a module that changes", () => {
  let copy: Runner;
  const path = () => join(project.root, "playtest", "copy.ts");

  beforeAll(() => {
    writeFileSync(path(), readFileSync(join(project.root, "playtest", "game.ts"), "utf8"));
    copy = new Runner({ root: project.root, module: "playtest/copy.ts" });
  });

  afterAll(() => copy.close());

  it("is injected again without a reload, keeping sent reflexes and stopping the module's", async () => {
    const { player } = await copy.join({ url: "/?room=reinject" });
    // Counts animation frame callbacks waiting to run, each a live everyFrame or the game's loop.
    await copy.do(player, {
      source: `
        const pending = new Set();
        const raf = window.requestAnimationFrame.bind(window);
        const caf = window.cancelAnimationFrame.bind(window);
        window.requestAnimationFrame = (fn) => { const id = raf((t) => { pending.delete(id); fn(t); }); pending.add(id); return id; };
        window.cancelAnimationFrame = (id) => { pending.delete(id); caf(id); };
        window.pendingFrames = () => pending.size;
        await ctx.frame(); await ctx.frame();
      `,
    });
    const frames = async () => ((await copy.do(player, { source: "await ctx.frame(); await ctx.frame(); return window.pendingFrames()" })).result as number);
    const before = await frames();
    await copy.reflex(player, { name: "ticker", args: { every: 5 } });
    await copy.reflex(player, { name: "mine", source: "let n = 0; ctx.everyFrame(() => { if (++n % 5 === 0) ctx.emit('mine', { n }); }); ctx.on('ping', () => ctx.emit('pong'));" });
    await copy.do(player, { source: "window.marker = 'still here'" });
    const nested = copy.do(player, { source: "return ctx.run('walkTo', { x: 900 })", wait: true });
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(path(), readFileSync(path(), "utf8").replace('description: "Press t, which opens or closes the first crate"', 'description: "Opens or closes the first crate, again"'));
    expect(await nested).toMatchObject({ aborted: "the module was injected again" });
    await until(async () => (await copy.listen(player, 0)).events.some((e) => e.type === "module"));
    const { state } = await copy.describe(player);
    expect(state).toMatchObject({ reflexes: [{ name: "mine", from: "sent" }] });
    expect((await copy.catalog(player)).commands).toMatchObject({ toggleCrate: { description: "Opens or closes the first crate, again" } });
    expect(await copy.do(player, { source: "return window.marker" })).toMatchObject({ result: "still here" });
    await new Promise((r) => setTimeout(r, 300));
    const { events } = await copy.listen(player, 0);
    expect(events.some((e) => e.name === "mine")).toBe(true);
    expect(events.some((e) => e.name === "tick")).toBe(false);
    // The game's loop and the sent reflex's everyFrame; the module's ticker ended with it.
    expect(await frames()).toBe(before + 1);
    // The old module's subscriptions are gone: one emit reaches one listener.
    await copy.do(player, { source: "ctx.emit('ping')" });
    expect((await copy.listen(player, 0)).events.filter((e) => e.name === "pong")).toHaveLength(1);
  });

  it("releases the keys a module command held when the module is injected again", async () => {
    const { player } = await copy.join({ url: "/?room=reinject-keys" });
    await copy.do(player, { command: "walkTo", args: { x: 900 }, wait: false });
    await sleep(350);
    writeFileSync(path(), readFileSync(path(), "utf8").replace("Walk left or right to x", "Walk left or right to x, again"));
    await until(async () => (await copy.listen(player, 0)).events.some((e) => e.type === "module"));
    await sleep(300);
    const log = (await copy.do(player, { source: "return window.keyLog" })).result as string[];
    expect(log).toContain("dArrowRight");
    expect(keysDown(log)).toEqual([]);
  });

  it("keeps the old module when the new one fails to bundle", async () => {
    const { player } = await copy.join({ url: "/?room=broken" });
    writeFileSync(path(), readFileSync(path(), "utf8").replace("export default definePlaytest({", "export default definePlaytest({{"));
    let error: unknown;
    await until(async () => {
      error = (await copy.listen(player, 0)).events.find((e) => e.type === "module")?.error;
      return error !== undefined;
    });
    expect(error).toMatch(/^the playtest module failed to bundle: .*copy\.ts:\d+:\d+: .*; the module from before stays in place$/);
    expect(Object.keys((await copy.catalog(player)).commands as object)).toEqual(["walkTo", "toggleCrate", "shout"]);
  });
});

describe("speaking without a working microphone", () => {
  it("says why a line wasn't heard: no voice, no voice server", async () => {
    const quiet = await runner.join({ url: "/?room=say-quiet" });
    expect(await runner.sayAsPlayer(quiet.player, "hello")).toMatchObject({
      spoken: false,
      reason: "the game never joined voice (joinVoice from @irtio/client/voice); a chat hook in the playtest module would send the line in the game's text chat instead",
    });
    const unserved = await runner.join({ url: "/?room=say-unserved&voice&mic" });
    expect(await runner.sayAsPlayer(unserved.player, "hello")).toMatchObject({ spoken: false, reason: "the room has no voice server: the router granted this connection no voice" });
    await runner.do(unserved.player, { source: "ctx.say('goblin at the door'); await ctx.wait(300);" });
    const said = (await runner.listen(unserved.player, 0)).events.find((e) => e.type === "said");
    expect(said).toMatchObject({ from: "sent code", text: "goblin at the door.", spoken: false, reason: "the room has no voice server: the router granted this connection no voice" });
  });

  it("says a line in the game's text chat through the module's chat hook, and hears the chat the module reports", async () => {
    const module = (always: boolean) =>
      `import { definePlaytest } from "@irtio/playtest";\nexport default definePlaytest({ chatAlways: ${always}, async chat(ctx, text) { if (!document.querySelector("#chat")) document.body.insertAdjacentHTML("beforeend", '<input id="chat">'); await ctx.page.fill("#chat", text); (globalThis as any).chatted = (document.querySelector("#chat") as HTMLInputElement).value; } });\n`;
    writeFileSync(join(project.root, "playtest", "chat.ts"), module(false));
    writeFileSync(join(project.root, "playtest", "chat-always.ts"), module(true));
    const chatty = new Runner({ root: project.root, module: "playtest/chat.ts", speech: shellSpeech });
    const always = new Runner({ root: project.root, module: "playtest/chat-always.ts", speech: shellSpeech });
    try {
      const quiet = await chatty.join({ url: "/?room=chat-quiet" });
      expect(await chatty.sayAsPlayer(quiet.player, "over here")).toEqual({ spoken: true, chat: true });
      expect(await chatty.do(quiet.player, { source: "return globalThis.chatted" })).toMatchObject({ result: "over here" });
      // On voice, a module that doesn't say always speaks.
      const voiced = await chatty.join({ url: "/?room=chat-voiced&voice&mic" });
      expect(await chatty.sayAsPlayer(voiced.player, "hello")).toMatchObject({ spoken: false, reason: "the room has no voice server: the router granted this connection no voice" });
      const onVoice = await always.join({ url: "/?room=chat-always&voice&mic" });
      expect(await always.sayAsPlayer(onVoice.player, "typed anyway")).toEqual({ spoken: true, chat: true });

      await chatty.do(quiet.player, { source: "ctx.heard('need a hand?', 'guest:bo')" });
      expect(chatty.notifications(quiet.player)).toBe(1);
      expect(await chatty.wake(quiet.player, new AbortController().signal)).toMatch(/chat: "need a hand\?"/);
      const events = (await chatty.listen(quiet.player, 0)).events;
      expect(events).toContainEqual(expect.objectContaining({ type: "speech", player: "guest:bo", text: "need a hand?", chat: true }));
      await chatty.do(quiet.player, { source: "ctx.heard('my own line', ctx.room.player); ctx.heard('  ', 'guest:bo')" });
      expect(chatty.notifications(quiet.player)).toBe(0);
      expect(await chatty.sayAsPlayer(quiet.player, "not waiting", false)).toEqual({ spoken: true, chat: true, waited: false });
    } finally {
      await chatty.close();
      await always.close();
    }
  });

  it("doesn't load the speech engines for a game that joins voice in a room with no voice server", async () => {
    const before = process.env.HF_HUB_OFFLINE;
    process.env.HF_HUB_OFFLINE = "1";
    const builtIn = new Runner({ root: project.root, module: "playtest/game.ts" });
    try {
      const joined = await builtIn.join({ url: "/?room=no-server-models&voice&mic" });
      expect(joined).not.toHaveProperty("speech");
      await sleep(1_000);
      expect(builtIn.speechStatus()).toEqual({ listen: { state: "not loaded" }, speak: { state: "not loaded" } });
      expect(await builtIn.describe(joined.player)).not.toHaveProperty("speech");
    } finally {
      await builtIn.close();
      if (before === undefined) delete process.env.HF_HUB_OFFLINE;
      else process.env.HF_HUB_OFFLINE = before;
    }
  });
});
