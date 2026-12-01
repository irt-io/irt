import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    globalSetup: ["./test/setup.ts"],
    // Chromium and irt dev on busy CI runners are far slower than on an idle machine, so the
    // files run one at a time, with long timeouts.
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    include: ["test/**/*.test.ts"],
    // A test that loads the built-in speech engines by mistake downloads their models here, not
    // into the user's cache.
    env: { IRT_PLAYTEST_CACHE: join(tmpdir(), "irt-playtest-test-models") },
  },
});
