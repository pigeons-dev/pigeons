import { eq, and, lte, notInArray } from 'drizzle-orm'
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

export function createWorker(db: DB, config: Config) {
  configureEncryption(config)

  let running = false
  let timer: ReturnType<typeof setTimeout> | null = null

  async function poll() {
    if (!running) return

    try {
      const now = new Date().toISOString()

      const pending = await db
        .select()
        .from(jobs)
        // cross-organization: one worker runs every organization's jobs. A suspended organization's jobs wait
        // until it is active again.
        .where(
          and(
            eq(jobs.status, 'pending'),
            lte(jobs.runAt, now),
            notInArray(
              jobs.organizationId,
              db.select({ id: organizations.id }).from(organizations).where(eq(organizations.status, 'suspended')),
            ),
          ),
        )
        .limit(10)

      for (const job of pending) {
        await db
          .update(jobs)
          .set({ status: 'running', startedAt: new Date().toISOString(), attempts: job.attempts + 1 })
          .where(inOrganization(jobs, job.organizationId, eq(jobs.id, job.id), eq(jobs.status, 'pending')))

        const handler = handlers[job.type]
        if (!handler) {
          await db
            .update(jobs)
            .set({ status: 'dead', lastError: `Unknown job type: ${job.type}`, completedAt: new Date().toISOString() })
            .where(inOrganization(jobs, job.organizationId, eq(jobs.id, job.id)))
          continue
        }

        try {
          await handler(db, config, job.payload as Record<string, unknown>)
          await db
            .update(jobs)
            .set({ status: 'completed', completedAt: new Date().toISOString() })
            .where(inOrganization(jobs, job.organizationId, eq(jobs.id, job.id)))
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err)
          const nextAttempt = job.attempts + 1

          if (nextAttempt >= job.maxAttempts) {
            await db
              .update(jobs)
              .set({ status: 'dead', lastError: error, completedAt: new Date().toISOString() })
              .where(inOrganization(jobs, job.organizationId, eq(jobs.id, job.id)))
          } else {
            const backoffMs = Math.min(60_000 * Math.pow(2, nextAttempt - 1), 900_000)
            const retryAt = new Date(Date.now() + backoffMs).toISOString()
            await db
              .update(jobs)
              .set({ status: 'pending', lastError: error, runAt: retryAt })
              .where(inOrganization(jobs, job.organizationId, eq(jobs.id, job.id)))
          }
        }
      }
    } catch (err) {
      console.error('Worker poll error:', err)
    }

    if (running) {
      timer = setTimeout(poll, config.workerPollInterval)
    }
  }

  return {
    start() {
      running = true
      poll()
    },
    stop() {
      running = false
      if (timer) clearTimeout(timer)
    },
  }
}
