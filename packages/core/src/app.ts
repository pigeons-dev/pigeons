import { readFileSync } from 'node:fs'
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { createAuthMiddleware, noAgentKeys, requirePlatformKey, requireScopes } from './middleware/auth.js'
import { errorHandler } from './middleware/error-handler.js'
import { AppError, ValidationError } from './utils/errors.js'
import { createIdempotencyMiddleware } from './middleware/idempotency.js'
import { rateLimit } from './middleware/rate-limit.js'
import { createEmailRoutes } from './routes/emails.js'
import { createDomainRoutes } from './routes/domains.js'
import { createApiKeyRoutes, createOwnApiKeyRoute } from './routes/api-keys.js'
import { createAgentRoutes } from './routes/agents.js'
import { createApprovalPageRoutes } from './routes/approval-page.js'
import { createApprovalRoutes } from './routes/approvals.js'
import { createAuditRoutes } from './routes/audit.js'
import { createOrganizationRoutes, createOwnOrganizationRoutes, createRuleRoutes } from './routes/organizations.js'
import { createTemplateRoutes } from './routes/templates.js'
import { createContactRoutes } from './routes/contacts.js'
import { createSesEventRoutes } from './routes/ses-events.js'
import { createInboxRoutes } from './routes/inboxes.js'
import { createSesInboundRoutes } from './routes/ses-inbound.js'
import { createWebhookRoutes } from './routes/webhooks.js'
import { createCampaignRoutes } from './routes/campaigns.js'
import { createSequenceRoutes } from './routes/sequences.js'
import { createTopicRoutes } from './routes/topics.js'
import { createTrackingRoutes } from './routes/tracking.js'
import { createUnsubscribeRoutes } from './routes/unsubscribe.js'
import { createA2aRoutes } from './routes/a2a.js'
import { createSlackEventRoutes } from './routes/slack-events.js'
import { createStatsRoutes } from './routes/stats.js'
import { createSuppressionRoutes } from './routes/suppressions.js'
import { createMcpRoutes } from './routes/mcp.js'
import { isMultiTenant } from './services/domain-policy.js'
import { configureSlack } from './services/slack/client.js'
import { configureEncryption } from './utils/secret-box.js'
import type { DB } from './db/index.js'
import type { Config } from './config.js'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }

/** Sending an email or a message from a mailbox: the requests that can carry files */
const TAKES_FILES = /^\/v1\/(?:emails(?:\/batch)?|(?:agents|inboxes)\/[^/]+\/messages)\/?$/i
const takesFiles = (req: Request) => req.method === 'POST' && TAKES_FILES.test(req.originalUrl.split('?')[0])

/** Ten megabytes of files are fourteen as base64, and the rest of the message comes on top */
const UPLOAD_LIMIT = '15mb'
/** Large requests that are in the works at the same time: on the whole server, and for one organization */
const UPLOADS_AT_ONCE = 6
const UPLOADS_AT_ONCE_EACH = 2

/**
 * Reads the body of a request that may carry files. It runs behind the key check, so a stranger cannot make the
 * server take in fifteen megabytes. And only a few large ones are in the works at a time: each is held in memory
 * whole, as text and again as its files, until it is answered. One organization that sends many at once must not
 * use up what the others need.
 */
function uploads() {
  const large = express.json({ limit: UPLOAD_LIMIT })
  let reading = 0
  const readingFor = new Map<string, number>()
  return (req: Request, res: Response, next: NextFunction) => {
    if (!takesFiles(req)) return next()
    // A request that does not say how large it is counts as large
    const stated = req.headers['content-length']
    if (stated !== undefined && Number(stated) <= 1024 * 1024) return large(req, res, next)
    const organization = (req as { apiKey?: { organizationId: string } }).apiKey?.organizationId ?? 'none'
    const mine = readingFor.get(organization) ?? 0
    if (reading >= UPLOADS_AT_ONCE || mine >= UPLOADS_AT_ONCE_EACH) {
      res.setHeader('Retry-After', '2')
      return next(new AppError('rate_limit_error', 'Too many large requests are being read at this moment. Try again in a few seconds', 'too_many_uploads', 429))
    }
    reading++
    readingFor.set(organization, mine + 1)
    let counted = true
    const done = () => {
      if (!counted) return
      counted = false
      reading--
      const left = (readingFor.get(organization) ?? 1) - 1
      if (left > 0) readingFor.set(organization, left)
      else readingFor.delete(organization)
    }
    // The place is given back when the answer has gone out, and not when the request has been read: what was read
    // stays in memory for as long as it is worked on
    res.once('close', done)
    large(req, res, next)
  }
}

export function createApp(db: DB, config: Config): Express {
  configureEncryption(config)
  configureSlack(config)

  const app = express()
  app.disable('x-powered-by')
  // Behind a proxy every caller would otherwise count as the proxy, and share one limit
  if (config.trustProxy) app.set('trust proxy', config.trustProxy)

  // First, so that every answer carries them, also those to Slack and to agents on other servers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('X-XSS-Protection', '0')
    next()
  })

  // Before the JSON parser: Slack signs the exact bytes it sent
  app.use('/v1/slack', rateLimit({ windowMs: 1000, max: 200 }), createSlackEventRoutes(db, config))

  app.use('/a2a', createA2aRoutes(db, config))

  // The endpoints that take files read a larger body, and only once the caller has shown a key: see below
  const small = express.json({ limit: '1mb' })
  app.use((req, res, next) => (takesFiles(req) ? next() : small(req, res, next)))

  // The same tools the MCP program offers, for clients that connect over HTTP. Off with PIGEONS_MCP=false
  if (config.mcp !== false) app.use('/mcp', createMcpRoutes(db, config))

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', version })
  })

  const auth = createAuthMiddleware(db, config)
  const idempotency = createIdempotencyMiddleware(db)

  const api = express.Router()
  api.use(auth)
  // A value given twice arrives as a list, which no endpoint expects
  api.use((req, _res, next) => {
    const twice = Object.entries(req.query).find(([, value]) => typeof value !== 'string')
    next(twice ? new ValidationError(`Give '${twice[0]}' only once`) : undefined)
  })
  api.use(uploads())
  api.use(idempotency)

  const defaults: NonNullable<Config['rateLimits']> = { emails: 100, domains: 10, apiKeys: 10, templates: 50, contacts: 50, inboxes: 50, webhooks: 10, campaigns: 50, sequences: 50, topics: 20 }
  const rl = config.rateLimits ?? defaults
  // With several organizations, all keys of one organization together get five times the limit of a single key
  const limit = (max: number) => rateLimit({ max, organizationMax: isMultiTenant(config) ? max * 5 : undefined })

  api.use('/organizations', limit(rl.domains), requirePlatformKey(config), createOrganizationRoutes(db, config))
  api.use('/organization', limit(rl.domains), createOwnOrganizationRoutes(db, config))
  api.use('/api-keys/self', limit(rl.inboxes), createOwnApiKeyRoute())
  api.use('/agents', limit(rl.agents ?? rl.inboxes), requireScopes(db, 'agents'), createAgentRoutes(db, config))
  api.use('/rules', limit(rl.inboxes), requireScopes(db, 'agents'), noAgentKeys, createRuleRoutes(db))
  api.use('/approvals', limit(rl.inboxes), requireScopes(db, 'approvals'), createApprovalRoutes(db, config))
  api.use('/audit', limit(rl.inboxes), requireScopes(db, 'audit'), createAuditRoutes(db))
  api.use('/emails', limit(rl.emails), requireScopes(db, 'emails'), createEmailRoutes(db, config))
  api.use('/domains', limit(rl.domains), requireScopes(db, 'domains'), createDomainRoutes(db, config))
  api.use('/api-keys', limit(rl.apiKeys), requireScopes(db, 'api_keys'), createApiKeyRoutes(db))
  api.use('/templates', limit(rl.templates), requireScopes(db, 'templates'), createTemplateRoutes(db))
  api.use('/contacts', limit(rl.contacts), requireScopes(db, 'contacts'), createContactRoutes(db))
  api.use('/suppressions', limit(rl.contacts), requireScopes(db, 'suppressions'), createSuppressionRoutes(db))
  api.use('/inboxes', limit(rl.inboxes), requireScopes(db, 'inboxes'), createInboxRoutes(db, config))
  api.use('/webhooks', limit(rl.webhooks), requireScopes(db, 'webhooks'), createWebhookRoutes(db))
  api.use('/campaigns', limit(rl.campaigns), requireScopes(db, 'campaigns'), createCampaignRoutes(db, config))
  api.use('/sequences', limit(rl.sequences), requireScopes(db, 'sequences'), createSequenceRoutes(db, config))
  api.use('/topics', limit(rl.topics), requireScopes(db, 'topics'), createTopicRoutes(db))
  api.use('/stats', limit(rl.domains), requireScopes(db, 'stats'), createStatsRoutes(db))

  // Public endpoints take no API key, so they are limited by caller address. The limits are far above normal
  // use (mail proxies fetch many pixels, SNS sends bursts) and only stop a flood.
  app.use('/v1/t', createTrackingRoutes(db, config))
  app.use('/v1/u', rateLimit({ windowMs: 60_000, max: 60 }), createUnsubscribeRoutes(db))
  app.use('/v1/a', rateLimit({ windowMs: 60_000, max: 60 }), createApprovalPageRoutes(db, config))

  // SNS sends notifications with Content-Type: text/plain containing JSON
  const snsTextParser = express.json({ type: 'text/plain' })
  app.use('/v1/internal/ses', rateLimit({ windowMs: 1000, max: 200 }), snsTextParser, createSesEventRoutes(db, config))
  app.use('/v1/internal/ses/inbound', snsTextParser, createSesInboundRoutes(db, config))

  app.use('/v1', api)

  app.use(errorHandler)

  return app
}
