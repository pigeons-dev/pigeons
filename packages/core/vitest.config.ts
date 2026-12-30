import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Only the sources: the build leaves compiled copies of the tests in dist, which must not run a second time
    include: ['src/**/*.test.ts'],
    // Fails for a query that would read a whole table of messages
    setupFiles: ['src/__tests__/helpers/plans.ts'],
    // The machines that check pull requests are up to ten times slower than a laptop
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // No test reaches AWS. A call that a test forgot to replace fails here, on this machine, at once
    env: { AWS_ENDPOINT_URL: 'http://127.0.0.1:1', AWS_MAX_ATTEMPTS: '1' },
    // pnpm test:coverage. Templates render in a thread of their own, which the count does not see
    coverage: { include: ['src/**/*.ts'], exclude: ['src/__tests__/**'], reporter: ['text-summary', 'json-summary'] },
  },
})
