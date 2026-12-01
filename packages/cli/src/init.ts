import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { CliError } from "./api.js";
import { CONFIG, SDK_VERSION } from "./build.js";
import { isSlug } from "./config.js";

// Plain JavaScript in the site's directory, so the page imports it as it is and the room, in
// TypeScript, gets its types from it.
const SCHEMA = `// @ts-check
import { call, defineCalls, defineSchema, entity } from "@irtio/client";

/** A player's square, found by its owner's player ID, the kind's key. */
export const Player = entity("player", { owner: "string", x: "f32", y: "f32", color: "string" }, { key: "owner" });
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
      owner: connection.player,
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
  expect(alice.view(Player).filter((p) => p.owner === "alice")).toHaveLength(1);
});

it("keeps a player's square across a dropped network, and removes it once they're gone", async () => {
  const t = testRoom(room, { config });
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  await t.settle(alice.client.calls.move({ dx: 1, dy: 0 }));
  const before = bob.view(Player).find((p) => p.owner === "alice")!;
  alice.drop();
  await alice.reconnected();
  expect(alice.view(Player).filter((p) => p.owner === "alice")).toEqual([before]);
  await alice.close();
  await t.host.advance(11_000);
  expect(bob.view(Player).filter((p) => p.owner === "alice")).toEqual([]);
});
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
      import { Player, schema } from "./schema.js";

      const canvas = document.querySelector("canvas");
      const ctx = canvas.getContext("2d");
      const status = document.querySelector("#status");

      // "main" is a room URL relative to the project URL in the page's <meta name="irt-project">,
      // which irt dev and the project's site add. A guest is kept per tab, so two tabs are two players.
      const room = await connect("main", { schema });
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

/** Scaffolds a minimal working project in `dir`, for the project `slug` or one named after the directory. */
export function init(dir: string, slug?: string): { root: string; slug: string; files: string[] } {
  const root = resolve(dir);
  if (slug !== undefined && !isSlug(slug)) throw new CliError(`--project ${slug} isn't a project slug; use 3 to 40 characters of a-z, 0-9 and -, starting with a letter`);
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
          dependencies: { "@irtio/client": `^${SDK_VERSION}`, "@irtio/room": `^${SDK_VERSION}` },
          devDependencies: { "@irtio/cli": `^${SDK_VERSION}`, "@irtio/testing": `^${SDK_VERSION}`, typescript: "^5.9.3", vitest: "^3.2.7" },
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
          include: ["src", "web", "irt.config.ts"],
        },
        null,
        2,
      ) + "\n",
    ".gitignore": "node_modules/\n.irt/\n",
    "src/room.ts": ROOM,
    "src/room.test.ts": TEST,
    "web/index.html": HTML.replace("TITLE", slug),
    "web/schema.js": SCHEMA,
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
