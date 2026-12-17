import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    // The core runs with no DOM; the device and panel tests opt into jsdom per file.
    environment: "node",
    typecheck: { enabled: true, include: ["src/**/*.test-d.ts"] },
  },
});
