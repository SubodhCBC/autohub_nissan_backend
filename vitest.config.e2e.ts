import { defineConfig } from 'vitest/config';

/**
 * End-to-end tests against the local Docker services (Postgres + Azurite):
 *   docker compose up -d && npm run db:migrate && npm run test:e2e
 * Files run one at a time: they share the database and the client IP.
 *
 * `npm run test:e2e:cov` also enforces a coverage floor. Most behaviour is
 * proven here against a real database (unit tests alone cover ~15%), so this
 * is where the gate lives. Raise the thresholds as coverage grows; never lower them.
 */
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['test/**/*.e2e-spec.ts'],
    fileParallelism: false,
    // Sized for a remote Neon dev branch, where every query pays the network round trip:
    // the slowest tests (admin MFA reset, concurrent Buy Now) take 30–50 s there.
    // A test that hits the limit leaves requests in flight when afterAll closes the
    // pool, which then shows up as "Connection terminated" or 503 noise in the log.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/generated/**', 'src/**/*.spec.ts', 'src/main.ts', 'src/instrumentation.ts', 'src/cli/**'],
      reporter: ['text-summary', 'lcov'],
      thresholds: { statements: 75, branches: 60, functions: 80, lines: 78 },
    },
  },
});
