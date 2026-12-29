import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Only the sources: the build leaves compiled copies of the tests in dist, which must not run a second time
    include: ['src/**/*.test.ts'],
  },
})
