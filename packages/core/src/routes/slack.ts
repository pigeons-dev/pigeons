import { z } from 'zod'
import type { Request, Router } from 'express'
import { actorOf, callingAgent, claimOf, organizationOf, requireAdmin, waitFor } from '../middleware/context.js'
import { getAgent } from '../services/agent-service.js'
import { MAX_WAIT_HOURS, holdMessage } from '../services/approvals.js'
import { connectSlack, disconnectSlack, newInstallLink, presentApp, getApp, setNotify, setTokens } from '../services/slack/apps.js'
import { slackError } from '../services/slack/client.js'
import { getSlackMessage, listSlackMessages, sendSlackMessage, showWorking, takeSlackMessage } from '../services/slack/messages.js'
import { SLACK_NEWS } from '../db/schema.js'
import { NotFoundError, UnprocessableError, ValidationError } from '../utils/errors.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const tokens = {
  botToken: z.string().startsWith('xoxb-', 'A bot token starts with xoxb-').optional(),
  appToken: z.string().startsWith('xapp-', 'An app token starts with xapp-').optional(),
  signingSecret: z.string().min(16).max(200).optional(),
}
const connectSchema = z.object({ configToken: z.string().min(10).max(1000).optional(), mode: z.enum(['socket', 'http']).optional(), ...tokens })
const tokensSchema = z.object(tokens)
const notifySchema = z.object({
  channel: z.string().min(2).max(100).nullable().optional(),
  on: z.array(z.enum(SLACK_NEWS)).max(3).optional(),
  approvers: z.array(z.string().min(2).max(100)).max(50).optional(),
})
const sendSchema = z.object({
  to: z.string().min(2).max(100),
  text: z.string().min(1).max(40_000),
  thread: z.string().regex(/^\d+\.\d+$/, 'thread is the time stamp of a Slack message').optional(),
  messageId: z.string().min(1).max(255).optional(),
  reason: z.string().max(1000).optional(),
  expiresInHours: z.number().positive().max(MAX_WAIT_HOURS).optional(),
})
const listSchema = z.object({
  direction: z.enum(['inbound', 'outbound']).optional(),
  status: z.enum(['new', 'taken', 'sending', 'sent', 'failed', 'unknown']).optional(),
  channel: z.string().optional(),
  thread: z.string().optional(),
  limit: z.coerce.number().int().positive().optional(),
  cursor: z.string().optional(),
})

/** The Slack app of an agent, and its messages: /v1/agents/:agent/slack. */
export function addSlackRoutes(router: Router, db: DB, config: Config, agentOf: (req: Request) => string): void {
  const find = (req: Request) => getAgent(db, organizationOf(req), agentOf(req))

  /** Runs a request, and turns what Slack refused into an answer that says so. */
  const route = (work: (req: Request, res: any) => Promise<unknown>) => async (req: any, res: any, next: any) => {
    try {
      const body = await work(req, res)
      if (!res.headersSent) res.json(body)
    } catch (err) {
      const error = slackError(err)
      next(error ? new UnprocessableError(`Slack answered: ${error}`, 'slack_refused') : err)
    }
  }

  router.get('/:agent/slack', route(async (req) => presentApp(await getApp(db, organizationOf(req), await find(req)))))

  router.post('/:agent/slack', route(async (req, res) => {
    requireAdmin(req)
    const agent = await find(req)
    res.status(201)
    return connectSlack(db, config, organizationOf(req), agent, connectSchema.parse(req.body), actorOf(req))
  }))

  router.post('/:agent/slack/install-link', route(async (req) => {
    requireAdmin(req)
    return newInstallLink(db, config, organizationOf(req), await find(req))
  }))

  router.post('/:agent/slack/tokens', route(async (req) => {
    requireAdmin(req)
    const agent = await find(req)
    const given = tokensSchema.parse(req.body)
    if (Object.keys(given).length === 0) throw new ValidationError('Give a botToken, an appToken or a signingSecret')
    return setTokens(db, organizationOf(req), agent, given, actorOf(req))
  }))

  router.patch('/:agent/slack', route(async (req) => {
    requireAdmin(req)
    const agent = await find(req)
    return setNotify(db, organizationOf(req), agent, notifySchema.parse(req.body), actorOf(req))
  }))

  router.delete('/:agent/slack', route(async (req) => {
    requireAdmin(req)
    const agent = await find(req)
    const removed = await disconnectSlack(db, organizationOf(req), agent.id, actorOf(req))
    if (!removed) throw new NotFoundError('Slack app of agent', agent.handle)
    return { ...removed, deleted: true }
  }))

  router.get('/:agent/slack/messages', route(async (req, res) => {
    return listSlackMessages(db, organizationOf(req), (await find(req)).id, {
      ...listSchema.parse(req.query),
      blocked: !callingAgent(req) && req.query.blocked === 'true',
      ...waitFor(req, res),
    })
  }))

  router.get('/:agent/slack/messages/:slackMessageId', route(async (req) =>
    getSlackMessage(db, organizationOf(req), (await find(req)).id, req.params.slackMessageId as string, !callingAgent(req)),
  ))

  router.post('/:agent/slack/messages', route(async (req, res) => {
    const agent = await find(req)
    const { reason, expiresInHours, ...message } = sendSchema.parse(req.body)
    const asAgent = callingAgent(req) !== null
    const result = await sendSlackMessage(db, organizationOf(req), agent.id, message, { actor: actorOf(req), asAgent })
    if (!result.held) {
      res.status(201)
      return result.message
    }
    const approval = await holdMessage(db, organizationOf(req), {
      agentId: agent.id, channel: 'slack', inboxId: null, hold: result.hold, input: result.input, reason, expiresInHours, actor: actorOf(req),
    })
    res.status(202)
    return {
      status: 'held',
      approvalId: approval.id,
      message: {
        secret_found: 'Not sent yet: the message seems to hold a password or a key, so a person has to approve it.',
        data_in_link: 'Not sent yet: a link or a picture in the message carries a long piece of data in its address, so a person has to approve it.',
      }[approval.why as string] ?? `Not sent yet: people outside your workspace can read ${result.input.toName}, so a person has to approve this message.`,
      expiresAt: approval.expiresAt,
    }
  }))

  router.post('/:agent/slack/messages/:slackMessageId/take', route(async (req) =>
    takeSlackMessage(db, organizationOf(req), (await find(req)).id, req.params.slackMessageId as string, claimOf(req)),
  ))

  router.post('/:agent/slack/messages/:slackMessageId/working', route(async (req) => {
    const agent = await find(req)
    const { working } = z.object({ working: z.boolean().default(true) }).parse(req.body ?? {})
    return showWorking(db, organizationOf(req), agent.id, req.params.slackMessageId as string, working)
  }))
}
