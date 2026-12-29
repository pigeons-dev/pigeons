import { and, asc, eq, inArray, lte, notInArray, type SQL } from 'drizzle-orm'
import { jobs, organizations } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { handleSendEmail } from './handlers/send-email.js'
import { handleWebhookDeliver } from './handlers/webhook-deliver.js'
import { expireApproval, notifyApprover } from '../services/approvals.js'
import { syncTask } from '../services/a2a/outgoing.js'
import { checkReceived } from '../services/slack/messages.js'
import { postNotice } from '../services/slack/notices.js'
import { handleSendCampaign } from './handlers/send-campaign.js'
import { handleProcessSequenceStep } from './handlers/process-sequence-step.js'
import type { DB } from '../db/index.js'
import { logError } from '../utils/log.js'
import { configureEncryption } from '../utils/secret-box.js'
import type { Config } from '../config.js'

type JobHandler = (db: DB, config: Config, payload: Record<string, unknown>) => Promise<void>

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
}

/**
 * Jobs that call servers of other people. Such a server can take its time on purpose, so these run beside the rest,
 * several at once, and each organization gets only a share of the places.
 */
const OUTSIDE = ['webhook.deliver', 'a2a.sync', 'slack.receive', 'slack.notice']
const MAX_OUTSIDE = 40
const MAX_OUTSIDE_PER_ORGANIZATION = 8

type Job = typeof jobs.$inferSelect

/**
 * Takes up calls that a stopped server left unfinished. They are safe to repeat: receivers know a delivery by its id.
 * Sending email is not among them, because it may have gone out.
 */
export async function resumeOutsideJobs(db: DB): Promise<void> {
  // cross-organization: startup over every organization
  await db.update(jobs).set({ status: 'pending' }).where(and(eq(jobs.status, 'running'), inArray(jobs.type, OUTSIDE)))
}

export function createWorker(db: DB, config: Config) {
  configureEncryption(config)

  let running = false
  const timers = new Set<ReturnType<typeof setTimeout>>()

  /** Jobs that are due, oldest first. A suspended organization's jobs wait until it is active again. */
  const due = (lane: SQL | undefined, limit: number, busy: string[] = []) =>
    db
      .select()
      .from(jobs)
      // cross-organization: one worker runs every organization's jobs
      .where(
        and(
          eq(jobs.status, 'pending'),
          lte(jobs.runAt, new Date().toISOString()),
          lane,
          busy.length > 0 ? notInArray(jobs.organizationId, busy) : undefined,
          notInArray(
            jobs.organizationId,
            db.select({ id: organizations.id }).from(organizations).where(eq(organizations.status, 'suspended')),
          ),
        ),
      )
      .orderBy(asc(jobs.runAt))
      .limit(limit)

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
      await handler(db, config, job.payload as Record<string, unknown>)
      await mark(job, { status: 'completed', completedAt: new Date().toISOString() })
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      const attempts = job.attempts + 1
      if (attempts >= job.maxAttempts) {
        await mark(job, { status: 'dead', lastError: error, completedAt: new Date().toISOString() })
      } else {
        const backoffMs = Math.min(60_000 * Math.pow(2, attempts - 1), 900_000)
        await mark(job, { status: 'pending', lastError: error, runAt: new Date(Date.now() + backoffMs).toISOString() })
      }
    }
  }

  /** Calls `round` again and again, with a pause in between, until the worker stops. */
  function repeat(round: () => Promise<void>) {
    const next = async () => {
      if (!running) return
      await round().catch((err) => logError('Worker poll error', err))
      if (!running) return
      const timer = setTimeout(() => {
        timers.delete(timer)
        void next()
      }, config.workerPollInterval)
      timers.add(timer)
    }
    void next()
  }

  async function ownJobs() {
    for (const job of await due(notInArray(jobs.type, OUTSIDE), 10)) await run(job)
  }

  const calling = new Map<string, number>()
  let calls = 0
  async function outsideJobs() {
    if (calls >= MAX_OUTSIDE) return
    const busy = [...calling].filter(([, count]) => count >= MAX_OUTSIDE_PER_ORGANIZATION).map(([id]) => id)
    for (const job of await due(inArray(jobs.type, OUTSIDE), 200, busy)) {
      const mine = calling.get(job.organizationId) ?? 0
      if (calls >= MAX_OUTSIDE) return
      if (mine >= MAX_OUTSIDE_PER_ORGANIZATION) continue
      calls++
      calling.set(job.organizationId, mine + 1)
      // Marked before the next round reads the list, so no job is started twice
      await mark(job, { status: 'running' })
      void run(job)
        .catch((err) => logError('Worker error', err))
        .finally(() => {
          calls--
          const left = (calling.get(job.organizationId) ?? 1) - 1
          if (left > 0) calling.set(job.organizationId, left)
          else calling.delete(job.organizationId)
        })
    }
  }

  return {
    start() {
      running = true
      repeat(ownJobs)
      repeat(outsideJobs)
    },
    stop() {
      running = false
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    },
  }
}
