import { defineConfig } from "vitest/config";

// TIP-223: the timing tests. Each `*.timing.test.ts` file asserts a wall-clock limit (for example
// the sanitizer worst cases). They run here, with coverage off and one file at a time, because
// coverage instrumentation slows the timed code about 2.5 times and other test files share the
// CPU. The normal run (vitest.config.ts) leaves them out. Put every new speed check in a
// `*.timing.test.ts` file. Keep the limits: a real slowdown still fails them.
export default defineConfig({
  test: {
    include: ["test/**/*.timing.test.ts"],
    setupFiles: ["test/support/setup-net.ts"],
    testTimeout: 20_000,
    fileParallelism: false,
    coverage: { enabled: false },
  },
});
