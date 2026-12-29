import { Router } from 'express'
import { processInboundEmail, type SesNotification } from '../services/inbound.js'
import { createSnsVerifier, SnsRejectedError, type SnsMessage } from '../services/sns.js'
import { scheduleNotice } from '../services/approvals.js'
import { planNotice } from '../services/slack/notices.js'
import { fireWebhooks } from '../services/webhook-service.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

export function createSesInboundRoutes(db: DB, config: Config): Router {
  const router = Router()
  const sns = createSnsVerifier(config)

  router.post('/', async (req, res, next) => {
    try {
      let message: SnsMessage
      try {
        message = await sns.verify(req.body)
        if (message.Type === 'SubscriptionConfirmation') {
          await sns.confirmSubscription(message)
          res.json({ confirmed: true })
          return
        }
      } catch (err) {
        if (!(err instanceof SnsRejectedError)) throw err
        res.status(403).json({ error: err.message })
        return
      }

      if (message.Type === 'Notification') {
        const payload = JSON.parse(message.Message as string)

        if (payload.notificationType === 'Received') {
          const notification = payload as SesNotification
          const result = await processInboundEmail(db, config, notification)

          if (result) {
            // SNS can deliver the same notification more than once
            if (!result.duplicate) {
              await fireWebhooks(db, result.organizationId, result.held ? 'message.review' : result.blocked ? 'message.blocked' : 'inbox.message.received', {
                ...(result.agentId ? { agent_id: result.agentId } : {}),
                inbox_id: result.inboxId,
                message_id: result.messageId,
                ...(result.threadId ? { thread_id: result.threadId } : {}),
              })
              if (result.agentId && !result.blocked) await planNotice(db, result.organizationId, result.agentId, 'email', result.messageId)
              // Somebody has to hear that mail waits for them, or it would wait for ever
              if (result.held) {
                await scheduleNotice(db, result.organizationId)
                if (result.agentId) await planNotice(db, result.organizationId, result.agentId, 'reviews', result.messageId)
              }
            }
            res.json({ processed: true, ...result })
          } else {
            res.json({ processed: false, reason: 'no_matching_inbox' })
          }
          return
        }
      }

      res.json({ processed: false, reason: 'unhandled_message_type' })
    } catch (err) {
      next(err)
    }
  })

  return router
}
