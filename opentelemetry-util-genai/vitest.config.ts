import { configDefaults, defineConfig } from "vitest/config";

const turnStreamGcTest = "test/event-log/turn-stream.gc.test.ts";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          exclude: [...configDefaults.exclude, "examples/**", turnStreamGcTest],
        },
      },
      {
        test: {
          name: "turn-stream-gc",
          environment: "node",
          include: [turnStreamGcTest],
          pool: "forks",
          execArgv: ["--expose-gc"],
        },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["src/**/*.ts"],
      thresholds: {
        lines: 50,
        functions: 50,
        branches: 40,
        statements: 50,
      },
    },
  },
});
