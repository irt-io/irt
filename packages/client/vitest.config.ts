import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  // Tests against a real local server took over 5 s, vitest's default, on busy CI runners,
  // though under a second on an idle machine.
  test: { testTimeout: 20_000 },
});
