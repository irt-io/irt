import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: "playtest-fixture",
  rooms: { default: "src/room.ts" },
  site: { dir: "web" },
  playtest: { module: "playtest/game.ts" },
});
