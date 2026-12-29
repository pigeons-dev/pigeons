import { readFileSync } from 'node:fs'
import express, { type Express } from 'express'
import { createAuthMiddleware, noAgentKeys, requirePlatformKey, requireScopes } from './middleware/auth.js'
import { errorHandler } from './middleware/error-handler.js'
import { ValidationError } from './utils/errors.js'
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
import { isMultiTenant } from './services/domain-policy.js'
import { configureSlack } from './services/slack/client.js'
import { configureEncryption } from './utils/secret-box.js'
import type { DB } from './db/index.js'
import type { Config } from './config.js'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }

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

  app.use(express.json({ limit: '1mb' }))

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
