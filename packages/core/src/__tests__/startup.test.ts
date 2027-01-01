import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it, expect, afterEach } from 'vitest'

// The server as an operator starts it: a process of its own, with settings from the environment and a database
// file on disk. Everything else is tested inside one process, which never runs the code that reads the settings.

const entry = fileURLToPath(new URL('../server.ts', import.meta.url))
// The server runs in an empty folder, so what loads TypeScript is named by where it is
const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href
const running: ChildProcess[] = []
const letters = (count: number) => randomBytes(count).toString('hex').slice(0, count)

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => resolve(port))
    })
  })

interface Started {
  output: () => string
  url: string
  folder: string
  /** Resolves with the exit code */
  ended: Promise<number | null>
  stop: () => Promise<number | null>
}

/** Starts the server in an empty folder, so that no settings file of this machine is read. */
async function start(settings: Record<string, string | undefined>, folder = mkdtempSync(join(tmpdir(), 'pigeons-start-'))): Promise<Started> {
  const port = await freePort()
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    // When the run is measured, the started server is measured too
    ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}),
    HOME: folder,
    // Nothing reaches AWS: the address answers nobody
    AWS_ENDPOINT_URL: 'http://127.0.0.1:1',
    AWS_MAX_ATTEMPTS: '1',
    PIGEONS_PORT: String(port),
    PIGEONS_DATABASE_URL: `file:${join(folder, 'pigeons.db')}`,
    PIGEONS_AWS_REGION: 'us-east-1',
    PIGEONS_AWS_ACCESS_KEY_ID: 'test',
    PIGEONS_AWS_SECRET_ACCESS_KEY: 'test',
    PIGEONS_FROM_EMAIL: 'hello@operator.example',
    PIGEONS_WORKER_POLL_INTERVAL: '100000',
  }
  for (const [name, value] of Object.entries(settings)) {
    if (value === undefined) delete env[name]
    else env[name] = value
  }
  const child = spawn(process.execPath, ['--import', loader, entry], { cwd: folder, env, stdio: ['ignore', 'pipe', 'pipe'] })
  running.push(child)
  let text = ''
  child.stdout!.on('data', (chunk) => (text += chunk))
  child.stderr!.on('data', (chunk) => (text += chunk))
  const ended = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
  return {
    output: () => text,
    url: `http://127.0.0.1:${port}`,
    folder,
    ended,
    stop: () => {
      child.kill('SIGTERM')
      return ended
    },
  }
}

async function listening(server: Started): Promise<void> {
  for (let tries = 0; tries < 1000; tries++) {
    if (server.output().includes('Pigeons is running')) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`The server did not start:\n${server.output()}`)
}

const KEY = /pgn_[A-Za-z0-9_-]{32,}/g

afterEach(() => {
  for (const child of running.splice(0)) child.kill('SIGKILL')
})

describe('starting the server', () => {
  it.each([
    ['no region', { PIGEONS_AWS_REGION: undefined }, 'PIGEONS_AWS_REGION: is not set, and the server needs it'],
    ['one half of the AWS keys', { PIGEONS_AWS_SECRET_ACCESS_KEY: undefined }, 'PIGEONS_AWS_ACCESS_KEY_ID'],
    ['a sender that is no address', { PIGEONS_FROM_EMAIL: 'nobody' }, 'PIGEONS_FROM_EMAIL'],
    ['an API key that is too short to be safe', { PIGEONS_API_KEY: 'pgn_short' }, 'PIGEONS_API_KEY'],
    ['a platform key given as the API key', { PIGEONS_API_KEY: `pgn_plat_${letters(40)}` }, 'PIGEONS_PLATFORM_KEY'],
    ['a platform key of the wrong kind', { PIGEONS_PLATFORM_KEY: `pgn_${letters(40)}` }, 'PIGEONS_PLATFORM_KEY'],
    ['an encryption key that is not 32 bytes', { PIGEONS_ENCRYPTION_KEY: 'too-short' }, 'PIGEONS_ENCRYPTION_KEY'],
    ['a time to keep records that is no number', { PIGEONS_RETENTION_DAYS: 'a while' }, 'PIGEONS_RETENTION_DAYS'],
    ['a port that is no number', { PIGEONS_PORT: 'http' }, 'PIGEONS_PORT'],
    ['more proxies than there can be', { PIGEONS_TRUST_PROXY: '99' }, 'PIGEONS_TRUST_PROXY'],
  ])('is refused with %s, and says what to change', async (_what, settings, named) => {
    const server = await start(settings)
    expect(await server.ended).toBe(1)
    expect(server.output()).toContain('Configuration errors')
    expect(server.output()).toContain(named)
    // What was set is not repeated in the output
    for (const value of Object.values(settings)) if (value && value.length > 12) expect(server.output()).not.toContain(value)
  }, 90_000)

  it('gives a new server one key, once, and keeps its database to itself', async () => {
    const first = await start({})
    await listening(first)
    const keys = first.output().match(KEY) ?? []
    expect(keys).toHaveLength(1)
    const key = keys[0]!
    expect(statSync(join(first.folder, 'pigeons.db')).mode & 0o777).toBe(0o600)

    const health = await fetch(`${first.url}/health`)
    expect(await health.json()).toMatchObject({ status: 'ok' })
    // Longer than the minute for which proxies reuse a connection, or some requests meet one that is being closed
    expect(health.headers.get('keep-alive')).toBe('timeout=75')
    expect((await fetch(`${first.url}/v1/agents`, { headers: { 'x-api-key': key } })).status).toBe(200)
    expect((await fetch(`${first.url}/v1/agents`)).status).toBe(401)
    // One organization: nobody manages others here, whatever key they hold
    expect((await fetch(`${first.url}/v1/organizations`, { headers: { 'x-api-key': key } })).status).toBe(403)

    // Asked to stop, it stops
    expect(await first.stop()).toBe(0)

    // Started again on the same database, it shows no key: the first one is the only time
    const second = await start({}, first.folder)
    await listening(second)
    expect(second.output().match(KEY)).toBeNull()
    expect((await fetch(`${second.url}/v1/agents`, { headers: { 'x-api-key': key } })).status).toBe(200)
  }, 150_000)

  it('answers those who wait when it is stopped, instead of keeping them and itself', async () => {
    const key = `pgn_${letters(40)}`
    const server = await start({ PIGEONS_API_KEY: key })
    await listening(server)
    const call = (path: string, body?: unknown) =>
      fetch(`${server.url}/v1${path}`, { method: body ? 'POST' : 'GET', headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    expect((await call('/agents', { handle: 'waiter', email: 'waiter@example.com' })).status).toBe(201)
    const waiting = call('/agents/waiter/messages?new=true&wait=30').then(async (res) => [res.status, ((await res.json()) as { data: unknown }).data])
    // Asked after the first one, so that the first one is being held by then
    await call('/agents/waiter/messages?new=true')
    const asked = performance.now()
    expect(await server.stop()).toBe(0)
    // After five seconds everything is cut. It does not come to that, though this connection could be used for 75 more
    expect(performance.now() - asked).toBeLessThan(4500)
    expect(await waiting).toEqual([200, []])
  }, 90_000)

  it('uses the key it is given without printing it, and retires it when another takes its place', async () => {
    const [old, next, platform] = [`pgn_${letters(40)}`, `pgn_${letters(40)}`, `pgn_plat_${letters(40)}`]
    const first = await start({ PIGEONS_API_KEY: old, PIGEONS_PLATFORM_KEY: platform })
    await listening(first)
    expect(first.output().match(KEY)).toBeNull()
    expect((await fetch(`${first.url}/v1/agents`, { headers: { 'x-api-key': old } })).status).toBe(200)
    expect((await fetch(`${first.url}/v1/organizations`, { headers: { 'x-api-key': platform } })).status).toBe(200)
    await first.stop()

    const second = await start({ PIGEONS_API_KEY: next, PIGEONS_PLATFORM_KEY: platform }, first.folder)
    await listening(second)
    expect(second.output()).not.toContain(old)
    expect(second.output()).not.toContain(next)
    expect((await fetch(`${second.url}/v1/agents`, { headers: { 'x-api-key': next } })).status).toBe(200)
    expect((await fetch(`${second.url}/v1/agents`, { headers: { 'x-api-key': old } })).status).toBe(401)
  }, 150_000)
})
