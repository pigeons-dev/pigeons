import { Worker } from 'node:worker_threads'
import { AppError, ValidationError } from '../utils/errors.js'

// Rendering a template is work that the writer of the template, and whoever filled in its data, decide the size of.
// It happens in one worker thread, away from the thread that answers requests, and is stopped when it takes too long
// or too much memory. The worker is then replaced.

/** A template that renders in this time on a slow machine is far larger than an email should be */
const TIMEOUT_MS = 3000
const MEMORY_MB = 384
/** Renders one organization may have waiting. More would only wait until their request has timed out */
const MAX_WAITING = 300

export interface Rendered {
  html: string
  text: string
}

interface Job {
  id: number
  source: string
  data: Record<string, unknown>
  resolve: (rendered: Rendered) => void
  reject: (err: Error) => void
}

type Answer = { ready: true } | { id: number; rendered: Rendered } | { id: number; failed: string }

const waiting = new Map<string, Job[]>()
let worker: Worker | null = null
let ready = false
let current: { job: Job; timer: ReturnType<typeof setTimeout> } | null = null
let lastId = 0
let servedLast: string | null = null
/** Workers in a row that stopped before they were ready. A renderer that cannot start is not started for ever */
let stillborn = 0

const failed = (why: string) => new ValidationError(`Template failed to render: ${why}`, 'template_error')

function start(): Worker {
  // From source (tests and `pnpm dev`) the worker is TypeScript as well, which tsx reads
  const typescript = import.meta.url.endsWith('.ts')
  const started = new Worker(new URL(typescript ? './template-worker.ts' : './template-worker.js', import.meta.url), {
    execArgv: typescript ? ['--import', 'tsx'] : [],
    resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB },
  })
  // A waiting render must not keep a stopping server alive
  started.unref()
  started.on('message', (answer: Answer) => {
    if (started !== worker) return
    if ('ready' in answer) {
      ready = true
      stillborn = 0
    } else if (current?.job.id === answer.id) {
      const { job, timer } = current
      clearTimeout(timer)
      current = null
      if ('rendered' in answer) job.resolve(answer.rendered)
      else job.reject(failed(answer.failed))
    }
    next()
  })
  const gone = (why: string) => {
    if (started !== worker) return
    replace(why)
  }
  started.on('error', (err: Error & { code?: string }) =>
    gone(err.code === 'ERR_WORKER_OUT_OF_MEMORY' ? `it needs more than ${MEMORY_MB} MB of memory` : 'the renderer stopped'),
  )
  started.on('exit', () => gone('the renderer stopped'))
  return started
}

/** Gives up on the worker and on what it was rendering. Whatever waits is rendered by a new one. */
function replace(why: string): void {
  const stopped = worker
  if (!ready && ++stillborn >= 3) {
    stillborn = 0
    for (const jobs of waiting.values()) for (const job of jobs) job.reject(new Error('The template renderer could not be started'))
    waiting.clear()
  }
  worker = null
  ready = false
  if (current) {
    clearTimeout(current.timer)
    current.job.reject(failed(why))
    current = null
  }
  void stopped?.terminate()
  next()
}

/** Takes the next render, from each organization in turn: whoever was served last waits for the others. */
function next(): void {
  if (current || waiting.size === 0) return
  worker ??= start()
  if (!ready) return

  const owners = [...waiting.keys()]
  const owner = owners.find((name) => name !== servedLast) ?? owners[0]
  const jobs = waiting.get(owner)!
  const job = jobs.shift()!
  // To the back of the line. `servedLast` covers the one whose line was empty when its next render arrived
  waiting.delete(owner)
  if (jobs.length > 0) waiting.set(owner, jobs)
  servedLast = owner

  const timer = setTimeout(() => replace(`took longer than ${TIMEOUT_MS / 1000} seconds`), TIMEOUT_MS)
  current = { job, timer }
  worker.postMessage({ id: job.id, source: job.source, data: job.data })
}

export function renderInWorker(source: string, data: Record<string, unknown>, owner: string): Promise<Rendered> {
  return new Promise((resolve, reject) => {
    const jobs = waiting.get(owner) ?? []
    if (jobs.length >= MAX_WAITING) {
      reject(new AppError('rate_limit_error', 'Too many templates are waiting to be rendered. Try again shortly', 'render_busy', 429))
      return
    }
    jobs.push({ id: ++lastId, source, data, resolve, reject })
    waiting.set(owner, jobs)
    next()
  })
}
