import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  // The local server's tests write data.sqlite, which takes seconds on CI's shared disks.
  test: { testTimeout: 20_000 },
});
