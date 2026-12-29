import { vi } from 'vitest'

/**
 * Waits until `check` no longer throws, and gives back what it returned.
 *
 * The machines that check pull requests can be ten times slower than a laptop. A test that waits a fixed moment and
 * expects the work to be done passes here and fails there, so tests wait for the work itself, and only give up when
 * something is really wrong. To show that something does not happen, wait for something else that comes after it.
 */
export const until = <T>(check: () => T | Promise<T>): Promise<T> => vi.waitFor(check, { timeout: 40_000, interval: 10 })
