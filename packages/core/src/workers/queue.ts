import { and, asc, eq, inArray, lte, notInArray, sql, type SQL } from 'drizzle-orm'
import { emails, jobs, organizations } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { handleSendEmail } from './handlers/send-email.js'
import { handleWebhookDeliver } from './handlers/webhook-deliver.js'
import { expireApproval, notifyApprover } from '../services/approvals.js'
import { countEmail } from '../services/counters.js'
import { sendScheduled } from '../services/scheduling.js'
import { syncTask } from '../services/a2a/outgoing.js'
import { checkReceived } from '../services/slack/messages.js'
import { postNotice } from '../services/slack/notices.js'
import { handleSendCampaign, pauseCampaign } from './handlers/send-campaign.js'
import { handleProcessSequenceStep } from './handlers/process-sequence-step.js'
import { fireWebhooks } from '../services/webhook-service.js'
import { PostponedError, StoppedError } from './stopped.js'
import type { DB } from '../db/index.js'
import { logError } from '../utils/log.js'
import { configureEncryption } from '../utils/secret-box.js'
import type { Config } from '../config.js'

/** `stopped` says whether the server is going down, for a job that is long enough to be asked */
type JobHandler = (db: DB, config: Config, payload: Record<string, unknown>, stopped: () => boolean) => Promise<void>

const handlers: Record<string, JobHandler> = {
  send_email: handleSendEmail,
  'webhook.deliver': handleWebhookDeliver,
  send_campaign: handleSendCampaign,
  process_sequence_step: handleProcessSequenceStep,
  'approval.notify': (db, config, payload) => notifyApprover(db, config, payload.organizationId as string),
  'a2a.sync': (db, _config, payload) => syncTask(db, payload as Parameters<typeof syncTask>[1]),
  'slack.receive': (db, _config, payload) => checkReceived(db, payload.organizationId as string, payload.messageId as string),
  'slack.notice': (db, _config, payload) => postNotice(db, payload as Parameters<typeof postNotice>[1]),
  'approval.expire': (db, _config, payload) => expireApproval(db, payload.approvalId as string),
  'message.send_scheduled': (db, config, payload) => sendScheduled(db, config, payload.scheduledId as string),
}

/**
 * Jobs that call servers of other people. Such a server can take its time on purpose, so these run beside the rest,
 * several at once, and each organization gets only a share of the places.
 */
const OUTSIDE = ['webhook.deliver', 'slack.receive', 'slack.notice']
/** Agents on other servers can take a minute to answer, so they have places of their own and hold up nothing else */
const AGENTS = ['a2a.sync']
const MAX_OUTSIDE = 40
const MAX_OUTSIDE_PER_ORGANIZATION = 8

/**
 * Jobs that write to a whole list of people, and take as long as the list is. They run beside the rest as well, one
 * at a time for each organization, so that a single email never waits for a campaign to finish.
 */
const BULK = ['send_campaign', 'process_sequence_step']
const MAX_BULK = 4

/** Milliseconds between two looks for work while jobs are under way */
const SHORT_PAUSE = 100

/** Jobs of one organization that are run before the next organization has its turn */
const TURN = 10

type Job = typeof jobs.$inferSelect

/**
 * Takes up what the last run left unfinished, after a crash or a restart that did not wait. Runs before the worker.
 *
 * Every job is safe to run again: whoever is called knows a call by its id, a campaign goes on after the last person it
 * wrote to, and an email that is no longer waiting is not sent. Only for an email that was on its way to SES in that
 * moment nobody can say whether it went out. It is not sent again, and the operator is told.
 */
export async function resumeJobs(db: DB): Promise<void> {
  // cross-organization: startup over every organization. One that waits for another try has a job that says so
  const retried = db.select({ id: sql`json_extract(${jobs.payload}, '$.emailId')` }).from(jobs).where(and(eq(jobs.type, 'send_email'), eq(jobs.status, 'pending')))
  // cross-organization: the same. The state is written out, not passed along, or SQLite would not see that a small index has exactly these rows
  const sending = db.select({ id: emails.id }).from(emails).where(sql`${emails.status} = 'sending'`)
  const wasCut = and(inArray(emails.id, sending), notInArray(emails.id, retried))
  // cross-organization: the same
  const cut = await db.select({ id: emails.id, organizationId: emails.organizationId, tags: emails.tags }).from(emails).where(wasCut)
  // cross-organization: the same. A campaign counts them as failed, so that its numbers add up
  await db.batch([db.update(emails).set({ status: 'failed' }).where(wasCut), ...cut.flatMap(({ organizationId, tags }) => countEmail(db, organizationId, tags, 'failed'))])
  for (const email of cut) await fireWebhooks(db, email.organizationId, 'email.failed', { email_id: email.id, reason: 'interrupted' })
  // cross-organization: startup over every organization
  await db.update(jobs).set({ status: 'pending' }).where(eq(jobs.status, 'running'))
}

export function createWorker(db: DB, config: Config) {
  configureEncryption(config)

  let running = false
  const timers = new Set<ReturnType<typeof setTimeout>>()

  /** What is due in a lane. A suspended organization's jobs wait until it is active again. */
  const dueIn = (lane: SQL | undefined, busy: string[] = []) =>
    and(
      eq(jobs.status, 'pending'),
      lte(jobs.runAt, new Date().toISOString()),
      lane,
      busy.length > 0 ? notInArray(jobs.organizationId, busy) : undefined,
      notInArray(
        jobs.organizationId,
        db.select({ id: organizations.id }).from(organizations).where(eq(organizations.status, 'suspended')),
      ),
    )

  /**
   * Jobs that are due, a few of each organization, oldest first. Taking simply the oldest would let one organization
   * with thousands of them keep everybody else's waiting.
   */
  async function due(lane: SQL | undefined, each: number, busy: string[] = []): Promise<Job[]> {
    // cross-organization: one worker runs every organization's jobs
    const waiting = await db.selectDistinct({ id: jobs.organizationId }).from(jobs).where(dueIn(lane, busy)).limit(200)
    const found: Job[] = []
    for (const { id } of waiting) {
      found.push(...(await db.select().from(jobs).where(inOrganization(jobs, id, dueIn(lane))).orderBy(asc(jobs.runAt)).limit(each)))
    }
    return found.sort((a, b) => (a.runAt < b.runAt ? -1 : a.runAt > b.runAt ? 1 : 0))
  }

  const mark = (job: Job, values: Partial<Job>) =>
    db.update(jobs).set(values).where(inOrganization(jobs, job.organizationId, eq(jobs.id, job.id)))

  async function run(job: Job) {
    await mark(job, { status: 'running', startedAt: new Date().toISOString(), attempts: job.attempts + 1 })
    const handler = handlers[job.type]
    if (!handler) {
      await mark(job, { status: 'dead', lastError: `Unknown job type: ${job.type}`, completedAt: new Date().toISOString() })
      return
    }
    try {
      await handler(db, config, job.payload as Record<string, unknown>, () => !running)
      await mark(job, { status: 'completed', completedAt: new Date().toISOString() })
    } catch (err) {
      if (err instanceof StoppedError) {
        // The next start goes on with it. It did not fail, so this was no attempt
        await mark(job, { status: 'pending', attempts: job.attempts })
        return
      }
      if (err instanceof PostponedError) {
        await mark(job, { status: 'pending', attempts: job.attempts, runAt: err.until })
        return
      }
      const error = err instanceof Error ? err.message : String(err)
      const attempts = job.attempts + 1
      if (attempts >= job.maxAttempts) {
        await mark(job, { status: 'dead', lastError: error, completedAt: new Date().toISOString() })
        // Nobody works on it any more, so it must not go on saying that it is being sent
        if (job.type === 'send_campaign') await pauseCampaign(db, job.organizationId, job.payload.campaignId as string, error)
      } else {
        const backoffMs = Math.min(60_000 * Math.pow(2, attempts - 1), 900_000)
        await mark(job, { status: 'pending', lastError: error, runAt: new Date(Date.now() + backoffMs).toISOString() })
      }
    }
  }

  /** Jobs that are being carried out, so that stopping can wait for them */
  const underWay = new Set<Promise<unknown>>()
  const follow = <T>(job: Promise<T>): Promise<T> => {
    const ended = job.catch(() => {}).finally(() => underWay.delete(ended))
    underWay.add(ended)
    return job
  }

  /**
   * Calls `round` again and again until the worker stops: at once when it found work, otherwise after a pause. The
   * pause is short while jobs of the round are still under way, because each that ends makes room for the next, and
   * longer when looking for work takes long, so that a great many waiting jobs do not keep the server busy.
   */
  function repeat(round: () => Promise<boolean>, underWay = () => false) {
    const next = async () => {
      if (!running) return
      const from = performance.now()
      const busy = await round().catch((err) => {
        logError('Worker poll error', err)
        return false
      })
      if (!running) return
      const short = Math.min(config.workerPollInterval, Math.max(SHORT_PAUSE, 5 * (performance.now() - from)))
      const timer = setTimeout(() => {
        timers.delete(timer)
        void next()
      }, busy ? 0 : underWay() ? short : config.workerPollInterval)
      timers.add(timer)
    }
    void next()
  }

  async function ownJobs() {
    const found = await due(notInArray(jobs.type, [...OUTSIDE, ...AGENTS, ...BULK]), TURN)
    for (const job of found) {
      if (!running) return false
      await follow(run(job))
    }
    return found.length > 0
  }

  const open = () => running

  /** A lane whose jobs run beside each other, up to `max` at once and `each` for one organization. */
  function beside(types: string[], max: number, each: number) {
    const running = new Map<string, number>()
    let total = 0
    async function round() {
      let started = false
      if (total >= max) return started
      const busy = [...running].filter(([, count]) => count >= each).map(([id]) => id)
      for (const job of await due(inArray(jobs.type, types), each, busy)) {
        const mine = running.get(job.organizationId) ?? 0
        if (total >= max || !open()) return started
        if (mine >= each) continue
        started = true
        total++
        running.set(job.organizationId, mine + 1)
        // Marked before the next round reads the list, so no job is started twice
        await mark(job, { status: 'running' })
        void follow(run(job))
          .catch((err) => logError('Worker error', err))
          .finally(() => {
            total--
            const left = (running.get(job.organizationId) ?? 1) - 1
            if (left > 0) running.set(job.organizationId, left)
            else running.delete(job.organizationId)
          })
      }
      return started
    }
    return [round, () => total > 0] as const
  }

  return {
    start() {
      running = true
      repeat(ownJobs)
      repeat(...beside(OUTSIDE, MAX_OUTSIDE, MAX_OUTSIDE_PER_ORGANIZATION))
      repeat(...beside(AGENTS, MAX_OUTSIDE, MAX_OUTSIDE_PER_ORGANIZATION))
      repeat(...beside(BULK, MAX_BULK, 1))
    },
    /** Starts nothing more. Resolves when what is under way has ended, so that no email is cut off on its way */
    async stop(): Promise<void> {
      running = false
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      await Promise.all(underWay)
    },
  }
}
