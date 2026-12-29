import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Only the sources: the build leaves compiled copies of the tests in dist, which must not run a second time
    include: ['src/**/*.test.ts'],
    // These tests start the program for real, each time. A slower machine needs more than the usual five seconds
    testTimeout: 60_000,
  },
})
