import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { CliError, DEFAULT_ROOMS } from "./api.js";
import { CONFIG, SDK_VERSION } from "./build.js";
import { isSlug } from "./config.js";

// @irtio/physics's peer dependency, which the room bundles; irt.io's physics bundle at the same
// version of @irtio/physics has it built in.
export const RAPIER_VERSION = "0.21.0";

// Plain JavaScript in the site's directory, so the page imports it as it is and the room, in
// TypeScript, gets its types from it.
const SCHEMA = `// @ts-check
import { call, defineCalls, defineSchema, entity } from "@irtio/client";

/** A player's square, found by its player's ID, the kind's key. */
export const Player = entity("player", { player: "string", x: "f32", y: "f32", color: "string" }, { key: "player" });
export const Score = entity("score", { moves: "u32" });

/** Imported by both the room and the page, so their schema hashes match. */
export const schema = defineSchema({
  state: Score,
  entities: [Player],
  calls: defineCalls({ move: call({ dx: "i8", dy: "i8" }) }),
});
`;

const ROOM = `import { defineRoom } from "@irtio/room";
import { Player, schema } from "../web/schema.js";

const COLORS = ["#e4572e", "#29335c", "#f3a712", "#669bbc", "#a8c686"];
const clamp = (v: number, max: number) => Math.min(max, Math.max(0, v));

export default defineRoom({
  schema,
  onJoin(connection, { room }) {
    // After a dropped network or a room host restart, the player's square from before is still here.
    if (room.entities.get(Player, connection.player)) return;
    room.entities.create(Player, {
      player: connection.player,
      x: 50 + Math.random() * 300,
      y: 50 + Math.random() * 200,
      color: COLORS[room.connections.size % COLORS.length]!,
    });
  },
  calls: {
    // The schema declares move's args, so the room has checked them before this runs.
    move({ dx, dy }, { room, connection }) {
      const square = room.entities.get(Player, connection.player);
      if (!square) return;
      square.x = clamp(square.x + Math.sign(dx) * 10, 400);
      square.y = clamp(square.y + Math.sign(dy) * 10, 300);
      room.state.moves += 1;
    },
  },
  // Not onLeave, which runs on every dropped connection: this runs when the player leaves, or
  // 10 s after their last connection dropped, so a reconnect keeps their square.
  onPlayerLeave(player, { room }) {
    const square = room.entities.get(Player, player);
    if (square) room.entities.delete(square);
  },
});
`;

const TEST = `import { testRoom } from "@irtio/testing";
import { expect, it } from "vitest";
import config from "../irt.config.js";
import { Player } from "../web/schema.js";
import room from "./room.js";

it("moves a player and shows the move to everyone", async () => {
  const t = testRoom(room, { config });
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  const before = alice.client.entities.get(Player, "alice")!.x;
  await t.settle(alice.client.calls.move({ dx: 1, dy: 0 }));
  const after = bob.client.entities.get(Player, "alice")!;
  expect(after.x).toBe(Math.fround(Math.min(400, before + 10)));
  expect(bob.client.state.moves).toBe(1);
});

it("keeps one square per player across a room host crash", async () => {
  const t = testRoom(room, { config });
  const alice = await t.connect({ player: "alice" });
  await t.host.crash();
  await alice.reconnected();
  expect(alice.view(Player).filter((p) => p.player === "alice")).toHaveLength(1);
});

it("keeps a player's square across a dropped network, and removes it once they're gone", async () => {
  const t = testRoom(room, { config });
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  await t.settle(alice.client.calls.move({ dx: 1, dy: 0 }));
  const before = bob.view(Player).find((p) => p.player === "alice")!;
  alice.drop();
  await alice.reconnected();
  expect(alice.view(Player).filter((p) => p.player === "alice")).toEqual([before]);
  await alice.close();
  await t.host.advance(11_000);
  expect(bob.view(Player).filter((p) => p.player === "alice")).toEqual([]);
});
`;

const PROJECT = `// The project URL, which the game's room URLs go under: irt dev's while the page is served from
// this machine or the local network, the deployed project's otherwise.
const local = /^(localhost$|127\\.|\\[::1\\]$|10\\.|192\\.168\\.|172\\.(1[6-9]|2\\d|3[01])\\.)/.test(location.hostname);
// irt dev serves the page and rooms on the same origin, including a custom --port.
// With a separate frontend dev server, set the local URL to irt dev's origin instead.
export const PROJECT = local ? \`\${location.origin}/SLUG/\` : "DEPLOYED";
`;

const CONFIG_TS = `import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: SLUG,
  rooms: { default: "src/room.ts" },
  site: { dir: "web" },
});
`;

// The import map gives the page the client from irt.io, the same code as @irtio/client on npm,
// so the page needs no build and the schema module imports "@irtio/client" in both places.
const HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>TITLE</title>
    <link rel="icon" href="data:," />
    <script type="importmap">
      { "imports": { "@irtio/client": "https://irt.io/client/${SDK_VERSION.split(".")[0]}.js" } }
    </script>
  </head>
  <body>
    <p id="status">connecting...</p>
    <canvas width="400" height="300" style="border: 1px solid #ccc"></canvas>
    <p>Arrow keys move your square. Each tab is its own player; add guest: "browser" to connect below to keep one player per browser.</p>
    <script type="module">
      import { connect } from "@irtio/client";
      import { PROJECT } from "./project.js";
      import { Player, schema } from "./schema.js";

      const canvas = document.querySelector("canvas");
      const ctx = canvas.getContext("2d");
      const status = document.querySelector("#status");

      // The room "main" of the project. A guest is kept per tab, so two tabs are two players.
      const room = await connect(\`\${PROJECT}main\`, { schema });
      const playing = () => (status.textContent = \`room \${room.id}, you are \${room.player}\`);
      playing();
      room.addEventListener("open", playing);
      room.addEventListener("waking", () => (status.textContent = "waking the room..."));
      room.addEventListener("reconnecting", () => (status.textContent = "reconnecting..."));
      room.addEventListener("close", (e) => (status.textContent = e.error?.message ?? "closed"));

      const moves = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      addEventListener("keydown", (e) => {
        const move = moves[e.key];
        // A move made while the connection is down is refused, and the next key tries again.
        if (move && room.readyState === "open") room.calls.move({ dx: move[0], dy: move[1] }).catch(() => {});
      });

      function draw() {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.globalAlpha = room.readyState === "open" ? 1 : 0.4;
        for (const p of room.entities.all(Player)) {
          ctx.fillStyle = p.color;
          ctx.fillRect(p.x - 8, p.y - 8, 16, 16);
        }
        ctx.fillStyle = "#222";
        ctx.fillText(\`moves: \${room.state.moves}\`, 8, 16);
        requestAnimationFrame(draw);
      }
      draw();
    </script>
  </body>
</html>
`;

// The physics starter. The stepper is in the module the room and the page share, and the page's
// import map gives it @irtio/physics/rapier2d from irt.io, so prediction needs no build either.
const PHYSICS_SHARED = `// @ts-check
import { defineSchema, entity } from "@irtio/client";
import { body, physics, RAPIER } from "@irtio/physics/rapier2d";

/** In metres, with y up; the page draws 20 pixels to a metre. */
export const WIDTH = 20;
export const Ball = entity("ball", { x: "f32", y: "f32", angle: "angle" });
export const Wall = entity("wall", { x: "f32", y: "f32", w: "f32", h: "f32" });
/** A player's character, found by its owner's player ID, the kind's key. */
export const Player = entity("player", { owner: "string", x: "f32", y: "f32", vy: "f32", grounded: "bool", color: "string" }, { key: "owner" });
export const Move = entity("move", { dx: "f32", jump: "bool" });

/**
 * Imported by both the room and the page, so their schema hashes match. dx is held: every page
 * steps other players as if still holding it, so it draws them where the room will have them and
 * predicts bumping into them. A jump is a one-shot, which would repeat, so it isn't held.
 */
export const schema = defineSchema({ entities: [Ball, Wall, Player], input: Move, held: ["dx"] });

/** @typedef {{ dx: number, jump: boolean }} Input */

/**
 * Steps the room, and on the page predicts the player's own character, with the same code.
 * @type {import("@irtio/physics/rapier2d").PhysicsStepper<Input>}
 */
export const stepper = physics({
  gravity: { x: 0, y: -20 },
  parseInput(raw) {
    const i = /** @type {Partial<Input>} */ (raw);
    if (typeof i.dx !== "number" || Math.abs(i.dx) > 1 || typeof i.jump !== "boolean") throw new TypeError("input is { dx, jump }");
    return { dx: i.dx, jump: i.jump };
  },
  bodies: [
    body(Ball, { type: "dynamic", colliders: () => RAPIER.ColliderDesc.ball(0.4).setRestitution(0.5) }),
    body(Wall, { type: "fixed", colliders: (w) => RAPIER.ColliderDesc.cuboid(w.w / 2, w.h / 2) }),
    body(Player, {
      type: "character",
      colliders: () => RAPIER.ColliderDesc.capsule(0.3, 0.4),
      player: (p) => p.owner,
      character: (c) => c.enableSnapToGround(0.1),
      // On a page this runs for the local player's character with their input and for other
      // players' with their held input, so it mustn't read anything but these arguments.
      control({ entity: p, move }, input, dt) {
        // No input is a player standing still, and gravity applies either way.
        p.vy = input?.jump && p.grounded ? 9 : p.vy - 20 * dt;
        p.grounded = move((input?.dx ?? 0) * 6 * dt, p.vy * dt);
        if (p.grounded && p.vy < 0) p.vy = 0;
      },
    }),
  ],
});
`;

const PHYSICS_ROOM = `import { defineRoom } from "@irtio/room";
import { Ball, Player, schema, stepper, Wall, WIDTH } from "../web/shared.js";

const COLORS = ["#e4572e", "#29335c", "#f3a712", "#669bbc", "#a8c686"];

export default defineRoom({
  schema,
  tickRate: 30,
  stepper,
  onCreate({ room }) {
    room.entities.create(Wall, { x: WIDTH / 2, y: -0.5, w: WIDTH, h: 1 });
    room.entities.create(Wall, { x: -0.5, y: 10, w: 1, h: 20 });
    room.entities.create(Wall, { x: WIDTH + 0.5, y: 10, w: 1, h: 20 });
    room.entities.create(Wall, { x: 13, y: 4, w: 4, h: 0.5 });
    for (let i = 0; i < 6; i++) room.entities.create(Ball, { x: 7 + i * 2, y: 8 + (i % 3) * 1.5 });
  },
  onJoin(connection, { room }) {
    // After a dropped network or a room host restart, the player's character is still here.
    if (room.entities.get(Player, connection.player)) return;
    // Spawned above the ground, so the capsule never starts inside the floor.
    room.entities.create(Player, { owner: connection.player, x: 1 + Math.random() * 4, y: 2, color: COLORS[room.connections.size % COLORS.length]! });
  },
  // Not onLeave, which runs on every dropped connection: this runs when the player leaves, or
  // 10 s after their last connection dropped, so a reconnect keeps their character.
  onPlayerLeave(player, { room }) {
    const p = room.entities.get(Player, player);
    if (p) room.entities.delete(p);
  },
});
`;

const PHYSICS_TEST = `import { testRoom } from "@irtio/testing";
import { expect, it, vi } from "vitest";
import config from "../irt.config.js";
import { Ball, Player, stepper } from "../web/shared.js";
import room from "./room.js";

it("drops the balls onto the floor, and the player's prediction agrees with the room", async () => {
  const t = testRoom(room, { config });
  const alice = await t.connect({ player: "alice" });
  const start = t.live.entities.get(Player, "alice")!.x;
  let ticks = 0;
  // Runs right for a second, jumping at the start, then stands still.
  const me = alice.predict(stepper, {
    find: (r) => r.entities.get(Player, r.player),
    sample: () => ({ dx: ticks < 30 ? 1 : 0, jump: ticks++ < 3 }),
  });
  await t.host.tick(150);
  for (const ball of t.live.entities.all(Ball)) expect(ball.y).toBeGreaterThan(0.3);
  expect(t.live.entities.get(Player, "alice")!.x).toBeGreaterThan(start + 1);
  expect(me.mispredictions).toBe(0);
  expect(me.settled).toBe(true);
});

it("draws another player running ahead of the room's last state, stepped with the direction they hold", async () => {
  const t = testRoom(room, { config });
  // The room places each player at a random x: Alice stands at 1 and Bob starts at 3, short of the balls.
  vi.spyOn(Math, "random").mockReturnValueOnce(0).mockReturnValueOnce(0.5);
  const alice = await t.connect({ player: "alice", network: { rttMs: 150 } });
  const bob = await t.connect({ player: "bob", network: { rttMs: 150 } });
  const me = alice.predict(stepper, { find: (r) => r.entities.get(Player, r.player), sample: () => ({ dx: 0, jump: false }) });
  bob.predict(stepper, { find: (r) => r.entities.get(Player, r.player), sample: () => ({ dx: 1, jump: false }) });
  const players = me.reckon(Player, ["x", "y"]);
  const interpolated = alice.client.interpolate(Player, ["x", "y"]);
  await t.host.tick(20);
  const theirs = alice.client.entities.get(Player, "bob")!;
  const live = t.live.entities.get(Player, "bob")!.x;
  // Interpolated, Bob is drawn a round trip and more behind; reckoned, where the room will have him.
  expect(interpolated.get(theirs).x).toBeLessThan(live);
  expect(players.get(theirs).x).toBeGreaterThan(live);
});
`;

const PHYSICS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>TITLE</title>
    <link rel="icon" href="data:," />
    <script type="importmap">
      {
        "imports": {
          "@irtio/client": "https://irt.io/client/${SDK_VERSION.split(".")[0]}.js",
          "@irtio/physics/rapier2d": "https://irt.io/physics/${SDK_VERSION.split(".")[0]}/rapier2d.js"
        }
      }
    </script>
  </head>
  <body>
    <p id="status">connecting...</p>
    <canvas width="400" height="300" style="border: 1px solid #ccc"></canvas>
    <p>Arrow keys run and space jumps. Your character is predicted, so it moves at once, and so are the balls you push and the other players, stepped with the direction they hold.</p>
    <script type="module">
      import { connect } from "@irtio/client";
      import { PROJECT } from "./project.js";
      import { Ball, Player, schema, stepper, Wall } from "./shared.js";

      const canvas = document.querySelector("canvas");
      const ctx = canvas.getContext("2d");
      const status = document.querySelector("#status");
      const SCALE = 20;
      const px = (x) => x * SCALE;
      const py = (y) => canvas.height - y * SCALE;

      const room = await connect(\`\${PROJECT}main\`, { schema });
      const playing = () => (status.textContent = \`room \${room.id}, you are \${room.player}\`);
      playing();
      room.addEventListener("open", playing);
      room.addEventListener("waking", () => (status.textContent = "waking the room..."));
      room.addEventListener("reconnecting", () => (status.textContent = "reconnecting..."));
      room.addEventListener("close", (e) => (status.textContent = e.error?.message ?? "closed"));

      const keys = new Set();
      // A tap released between two samples is never held at one, so presses wait for the next sample.
      const pressed = new Set();
      addEventListener("keydown", (e) => {
        if (e.key.startsWith("Arrow") || e.key === " ") e.preventDefault();
        keys.add(e.key);
        pressed.add(e.key);
      });
      addEventListener("keyup", (e) => keys.delete(e.key));
      const held = (key) => keys.has(key) || pressed.has(key);

      const me = room.predict(stepper, {
        find: (r) => r.entities.get(Player, r.player),
        sample: () => {
          const input = { dx: (held("ArrowRight") ? 1 : 0) - (held("ArrowLeft") ? 1 : 0), jump: held(" ") || held("ArrowUp") };
          pressed.clear();
          return input;
        },
      });
      // Other players where the room will have them, stepped with their held input: draw() would
      // interpolate them a round trip behind, since only what your input touches joins its bubble.
      const players = me.reckon(Player, ["x", "y"]);
      // A ball you push on your timeline, and the rest on the room's.
      const balls = me.draw(Ball, ["x", "y", "angle"]);

      function draw() {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.globalAlpha = room.readyState === "open" ? 1 : 0.4;
        ctx.fillStyle = "#888";
        for (const w of room.entities.all(Wall)) ctx.fillRect(px(w.x - w.w / 2), py(w.y + w.h / 2), px(w.w), px(w.h));
        for (const b of room.entities.all(Ball)) {
          const at = balls.get(b);
          ctx.beginPath();
          // From the angle round to it again, then in to the centre, so the ball shows its spin.
          ctx.arc(px(at.x), py(at.y), px(0.4), -at.angle, -at.angle + Math.PI * 2);
          ctx.lineTo(px(at.x), py(at.y));
          ctx.stroke();
        }
        const local = me.render(["x", "y"]);
        for (const p of room.entities.all(Player)) {
          const at = p.owner === room.player ? local : players.get(p);
          ctx.fillStyle = p.color;
          ctx.fillRect(px(at.x - 0.4), py(at.y + 0.7), px(0.8), px(1.4));
        }
        requestAnimationFrame(draw);
      }
      draw();
    </script>
  </body>
</html>
`;

// Tests under src alone, so a repository cloned or vendored into the project doesn't run its own.
const VITEST_CONFIG = `import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["src/**/*.{test,spec}.?(c|m)[jt]s?(x)"] } });
`;

const TEMPLATES = ["default", "physics"] as const;

/**
 * Scaffolds a minimal working project in `dir` from `template`, for the project `slug` or one
 * named after the directory, whose deployed rooms are under `rooms`.
 */
export function init(dir: string, slug?: string, template: string = "default", rooms = DEFAULT_ROOMS): { root: string; slug: string; files: string[] } {
  const root = resolve(dir);
  if (slug !== undefined && !isSlug(slug)) throw new CliError(`--project ${slug} isn't a project slug; use 3 to 40 characters of a-z, 0-9 and -, starting with a letter`);
  if (!(TEMPLATES as readonly string[]).includes(template)) throw new CliError(`--template ${template} isn't a template; use ${TEMPLATES.join(" or ")}`);
  const physics = template === "physics";
  slug ??= basename(root).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "my-game";
  if (!isSlug(slug)) throw new CliError(`can't make a project slug from ${basename(root)}; pass --project <slug>`);
  const files: Record<string, string> = {
    [CONFIG]: CONFIG_TS.replace("SLUG", JSON.stringify(slug)),
    "package.json":
      JSON.stringify(
        {
          name: slug,
          private: true,
          type: "module",
          scripts: { dev: "irt dev", test: "vitest run", typecheck: "tsc --noEmit", build: "irt build", deploy: "irt deploy" },
          dependencies: {
            "@irtio/client": `^${SDK_VERSION}`,
            "@irtio/room": `^${SDK_VERSION}`,
            ...(physics && { "@irtio/physics": `^${SDK_VERSION}`, "@dimforge/rapier2d-compat": RAPIER_VERSION }),
          },
          devDependencies: { "@irtio/cli": `^${SDK_VERSION}`, "@irtio/testing": `^${SDK_VERSION}`, "@types/node": "^24.19.2", typescript: "^5.9.3", vitest: "^5.1.2" },
          // npm 11 runs esbuild's install script either way, and warns on every install until it's listed here.
          allowScripts: { esbuild: true },
        },
        null,
        2,
      ) + "\n",
    "tsconfig.json":
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2023",
            lib: ["ES2023", "DOM", "DOM.Iterable"],
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            allowJs: true,
            checkJs: true,
            noEmit: true,
            skipLibCheck: true,
          },
          include: ["src", physics ? "web/shared.js" : "web/schema.js", "irt.config.ts", "irt.sim.ts"],
        },
        null,
        2,
      ) + "\n",
    "vitest.config.ts": VITEST_CONFIG,
    ".gitignore": "node_modules/\n.irt/\n",
    ...(physics
      ? { "src/room.ts": PHYSICS_ROOM, "src/room.test.ts": PHYSICS_TEST, "web/index.html": PHYSICS_HTML.replace("TITLE", slug), "web/shared.js": PHYSICS_SHARED }
      : { "src/room.ts": ROOM, "src/room.test.ts": TEST, "web/index.html": HTML.replace("TITLE", slug), "web/schema.js": SCHEMA }),
    "web/project.js": PROJECT.replace("SLUG", slug).replace("DEPLOYED", `${rooms.replace(/\/+$/, "")}/${slug}/`),
  };
  // Files already there, such as .git or notes, stay; init only refuses to overwrite.
  const taken = Object.keys(files).filter((path) => existsSync(join(root, path)));
  if (taken.length > 0) {
    const named = taken.length > 3 ? `${taken.slice(0, 3).join(", ")} and ${taken.length - 3} more` : taken.join(", ");
    throw new CliError(`${root} already has ${named}, which init would overwrite; move them, or run \`irt init <new directory>\``);
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { root, slug, files: Object.keys(files) };
}
