import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { eq, getTableName } from 'drizzle-orm'
import type { Router } from 'express'

vi.mock('@aws-sdk/client-sesv2', async () => (await import('./helpers/ses.js')).mockSes())
vi.mock('../utils/url-validation.js', () => ({ validateWebhookUrl: vi.fn(), fetchWebhook: vi.fn() }))

import { multiConfig, startServer, PLATFORM_KEY } from './helpers/multi-tenant.js'
import * as schema from '../db/schema.js'
import { generateId } from '../utils/id.js'
import { ORGANIZATION_TABLES } from '../services/organization-service.js'
import { createApprovalRoutes } from '../routes/approvals.js'
import { createRuleRoutes } from '../routes/organizations.js'
import { createAgentRoutes } from '../routes/agents.js'
import { createApiKeyRoutes } from '../routes/api-keys.js'
import { createCampaignRoutes } from '../routes/campaigns.js'
import { createContactRoutes } from '../routes/contacts.js'
import { createDomainRoutes } from '../routes/domains.js'
import { createEmailRoutes } from '../routes/emails.js'
import { createInboxRoutes } from '../routes/inboxes.js'
import { createSequenceRoutes } from '../routes/sequences.js'
import { createStatsRoutes } from '../routes/stats.js'
import { createSuppressionRoutes } from '../routes/suppressions.js'
import { createTemplateRoutes } from '../routes/templates.js'
import { createTopicRoutes } from '../routes/topics.js'
import { createWebhookRoutes } from '../routes/webhooks.js'

type Server = Awaited<ReturnType<typeof startServer>>
let server: Server
let owner: string // organization A's id
let ownerKey: string
let otherKey: string
const ids: Record<string, string> = {}

/** One row in every table, all belonging to organization A. */
async function fill() {
  const created = await server.call(PLATFORM_KEY, 'POST', '/organizations', { name: 'A', externalId: 'a' })
  owner = created.data.id
  ownerKey = created.data.apiKey
  otherKey = (await server.call(PLATFORM_KEY, 'POST', '/organizations', { name: 'B' })).data.apiKey

  const make = async (path: string, body: unknown) => {
    const reply = await server.call(ownerKey, 'POST', path, body, { 'idempotency-key': generateId('job') })
    expect(reply.status, `${path}: ${JSON.stringify(reply.data)}`).toBe(201)
    return reply.data
  }
  ids.domain = (await make('/domains', { domain: 'alpha.example' })).id
  const agent = await make('/agents', { handle: 'atlas', email: 'atlas@alpha.example' })
  ids.agent = agent.id
  ids.inbox = agent.email.inboxId
  ids.apiKey = (await make('/api-keys', { name: 'runtime', agent: 'atlas' })).id
  ids.message = (await make(`/agents/atlas/messages`, { to: 'x@alpha.example', subject: 'Secret', text: 'Secret' })).id
  ids.contact = (await make('/contacts', { email: 'person@alpha.example' })).id
  ids.suppression = (await make('/suppressions', { address: 'gone@alpha.example' })).id
  ids.template = (await make('/templates', { slug: 'welcome', name: 'W', subject: 'S', body: '<p>Hi</p>' })).id
  ids.topic = (await make('/topics', { name: 'News' })).id
  ids.webhook = (await make('/webhooks', { url: 'https://alpha.example/hook', events: ['email.sent'] })).id
  ids.email = (await make('/emails', { from: 'x@alpha.example', to: 'y@alpha.example', subject: 'S', text: 'T' })).id
  ids.campaign = (await make('/campaigns', { name: 'C', subject: 'S', fromEmail: 'x@alpha.example' })).id
  ids.sequence = (await make('/sequences', { name: 'S', steps: [{ type: 'delay', delayDuration: '1d' }] })).id
  expect((await server.call(ownerKey, 'POST', `/sequences/${ids.sequence}/activate`)).status).toBe(200)
  await make(`/sequences/${ids.sequence}/enroll`, { contactId: ids.contact })

  ids.rule = (await make('/agents/atlas/rules', { action: 'allow', match: 'friend.example' })).id
  ids.organizationRule = (await make('/rules', { action: 'block', match: 'enemy.example' })).id
  const { data: key } = await server.call(ownerKey, 'POST', '/api-keys', { name: 'k', agent: 'atlas' })
  const held = await server.call(key.key, 'POST', '/agents/me/messages', { to: 'new@stranger.example', subject: 'S', text: 'T' })
  expect(held.status).toBe(202)
  ids.approval = held.data.approvalId
  await server.db.insert(schema.approvalLinks).values({
    id: generateId('approvalLink'), organizationId: owner, tokenHash: 'x', approvalIds: [ids.approval], sentTo: 'boss@alpha.example', expiresAt: '2999-01-01',
  })

  await make('/agents', { handle: 'billing' })
  ids.task = (await make('/agents/atlas/tasks', { to: 'billing', text: 'Secret work' })).id

  await server.db.insert(schema.slackApps).values({
    id: generateId('slackApp'), organizationId: owner, agentId: ids.agent, status: 'connected', mode: 'http', appId: 'A1', teamId: 'T1',
  })
  ids.slackMessage = generateId('slackMessage')
  await server.db.insert(schema.slackMessages).values({
    id: ids.slackMessage, organizationId: owner, agentId: ids.agent, direction: 'inbound', channel: 'D1', channelType: 'direct', text: 'Secret', status: 'new',
  })

  ids.outside = generateId('outsideAgent')
  await server.db.insert(schema.outsideAgents).values({ id: ids.outside, organizationId: owner, agentId: ids.agent, handle: 'partner', keyHash: 'h' })

  const [thread] = await server.db.select().from(schema.threads)
  ids.thread = thread.id
  ids.delivery = generateId('webhookDelivery')
  await server.db.insert(schema.webhookDeliveries).values({
    id: ids.delivery, organizationId: owner, webhookId: ids.webhook, eventType: 'email.sent', payload: {},
  })
}

async function ownerRows() {
  const rows: Record<string, unknown[]> = {}
  for (const table of ORGANIZATION_TABLES) {
    rows[getTableName(table)] = await server.db.select().from(table).where(eq(table.organizationId, owner))
  }
  return rows
}

beforeAll(async () => {
  server = await startServer(multiConfig)
  await fill()
})
afterAll(() => server.close())

/** The routes the server really has, read from its routers, so a new one is tested without being listed here. */
function routesOf(router: Router): Array<{ method: string; path: string }> {
  return (router as any).stack
    .filter((layer: any) => layer.route)
    .flatMap((layer: any) =>
      Object.keys(layer.route.methods).map((method) => ({ method: method.toUpperCase(), path: layer.route.path as string })),
    )
}

const db = null as any
const routers: Array<{ prefix: string; router: Router; id: () => string[] }> = [
  { prefix: '/agents', router: createAgentRoutes(db, multiConfig), id: () => [ids.agent, 'atlas'] },
  { prefix: '/approvals', router: createApprovalRoutes(db, multiConfig), id: () => [ids.approval] },
  { prefix: '/rules', router: createRuleRoutes(db), id: () => [ids.organizationRule] },
  { prefix: '/api-keys', router: createApiKeyRoutes(db), id: () => [ids.apiKey] },
  { prefix: '/campaigns', router: createCampaignRoutes(db, multiConfig), id: () => [ids.campaign] },
  { prefix: '/contacts', router: createContactRoutes(db), id: () => [ids.contact, 'person@alpha.example'] },
  { prefix: '/domains', router: createDomainRoutes(db, multiConfig), id: () => [ids.domain] },
  { prefix: '/emails', router: createEmailRoutes(db, multiConfig), id: () => [ids.email] },
  { prefix: '/inboxes', router: createInboxRoutes(db, multiConfig), id: () => [ids.inbox] },
  { prefix: '/sequences', router: createSequenceRoutes(db, multiConfig), id: () => [ids.sequence] },
  { prefix: '/stats', router: createStatsRoutes(db), id: () => [] },
  { prefix: '/suppressions', router: createSuppressionRoutes(db), id: () => [ids.suppression, 'gone@alpha.example'] },
  { prefix: '/templates', router: createTemplateRoutes(db), id: () => [ids.template, 'welcome'] },
  { prefix: '/topics', router: createTopicRoutes(db), id: () => [ids.topic] },
  { prefix: '/webhooks', router: createWebhookRoutes(db), id: () => [ids.webhook] },
]

/** Bodies that would succeed on one's own data, so only the organization can be the reason for a refusal. */
function bodyFor(method: string, path: string): unknown {
  if (method === 'GET' || method === 'DELETE') return undefined
  if (path.endsWith('/a2a')) return { enabled: false }
  if (path.endsWith('/a2a/contacts')) return { name: 'mine', invite: true }
  if (path.endsWith('/slack')) return { configToken: 'xoxe.xoxp-config' }
  if (path.endsWith('/slack/tokens')) return { botToken: 'xoxb-1' }
  if (path.endsWith('/slack/messages')) return { to: 'C0TEAM00', text: 'T' }
  if (path.endsWith('/tasks')) return { to: 'atlas', text: 'T' }
  if (path.endsWith('/tasks/:taskId/messages')) return { text: 'T' }
  if (path.endsWith('/messages')) return { to: 'z@beta.example', subject: 'S', text: 'T' }
  if (path.endsWith('/rules')) return { action: 'allow', match: 'x@beta.example' }
  if (path.endsWith('/enroll')) return { contactId: ids.contact }
  if (method === 'PATCH' && path.includes('/threads/')) return { status: 'closed' }
  return method === 'PATCH' ? { name: 'Taken over' } : {}
}

describe('another organization', () => {
  it('has a row of organization A in every table to protect', async () => {
    for (const [table, rows] of Object.entries(await ownerRows())) expect(rows.length, table).toBeGreaterThan(0)
  })

  const withId = routers.flatMap(({ prefix, router, id }) =>
    routesOf(router).filter((route) => route.path.includes(':')).map((route) => ({ ...route, prefix, id })),
  )

  it.each(withId.map((route) => ({ ...route, name: `${route.method} ${route.prefix}${route.path}` })))(
    'gets 404 and changes nothing: $name',
    async ({ method, prefix, path, id }) => {
      const before = await ownerRows()
      for (const first of id()) {
        const url = path
          .replace(/^\/:\w+/, `/${first}`)
          .replace(':messageId', ids.message)
          .replace(':threadId', ids.thread)
          .replace(':taskId', ids.task)
          .replace(':slackMessageId', ids.slackMessage)
          .replace(':contact', ids.outside)
          .replace(':ruleId', ids.rule)
          .replace(':deliveryId', ids.delivery)
        expect(url).not.toContain(':')
        const reply = await server.call(otherKey, method, prefix + url, bodyFor(method, path))
        expect(reply.status, `${method} ${url}: ${JSON.stringify(reply.data)}`).toBe(404)
      }
      expect(await ownerRows()).toEqual(before)
    },
  )

  it.each(['/agents', '/approvals', '/audit', '/rules', '/api-keys', '/campaigns', '/contacts', '/domains', '/emails', '/inboxes', '/sequences', '/suppressions', '/templates', '/topics', '/webhooks'])(
    'sees none of it in GET %s',
    async (path) => {
      const mine = await server.call(ownerKey, 'GET', path)
      expect(mine.data.data.length).toBeGreaterThan(0)
      const theirs = await server.call(otherKey, 'GET', path)
      expect(theirs.status).toBe(200)
      const seen = JSON.stringify(theirs.data)
      for (const id of Object.values(ids)) expect(seen).not.toContain(id)
      expect(seen).not.toContain('alpha.example')
      expect(seen).not.toContain('enemy.example')
    },
  )

  it('sees none of it in GET /stats', async () => {
    await server.db.update(schema.emails).set({ status: 'delivered' }).where(eq(schema.emails.id, ids.email))
    expect((await server.call(ownerKey, 'GET', '/stats')).data.last24h.sent).toBe(1)
    const theirs = await server.call(otherKey, 'GET', '/stats')
    expect(theirs.data.last24h.sent).toBe(0)
    expect(theirs.data.topDomains).toEqual([])
  })

  it('can use the same names without a conflict', async () => {
    expect((await server.call(otherKey, 'POST', '/contacts', { email: 'person@alpha.example' })).status).toBe(201)
    expect((await server.call(otherKey, 'POST', '/topics', { name: 'News' })).status).toBe(201)
    expect((await server.call(otherKey, 'POST', '/agents', { handle: 'atlas' })).status).toBe(201)
    expect(
      (await server.call(otherKey, 'POST', '/templates', { slug: 'welcome', name: 'W', subject: 'S', body: '<p>B</p>' })).status,
    ).toBe(201)
  })

  it('cannot reach it by naming its ids inside its own requests', async () => {
    const send = await server.call(otherKey, 'POST', '/emails', {
      from: 'x@alpha.example', to: 'z@beta.example', templateId: ids.template,
    })
    expect(send.status).toBe(404)
    const own = await server.call(otherKey, 'POST', '/sequences', { name: 'S', steps: [{ type: 'delay' }] })
    await server.call(otherKey, 'POST', `/sequences/${own.data.id}/activate`)
    expect((await server.call(otherKey, 'POST', `/sequences/${own.data.id}/enroll`, { contactId: ids.contact })).status).toBe(404)
    expect((await server.call(otherKey, 'POST', '/api-keys', { name: 'k', agent: ids.agent })).status).toBe(404)
  })
})

describe('deleting an organization', () => {
  it('removes every row it had and leaves the others alone', async () => {
    const others = async () =>
      Promise.all(
        ORGANIZATION_TABLES.map(async (table) =>
          (await server.db.select().from(table)).filter((row: any) => row.organizationId !== owner),
        ),
      )
    const before = await others()
    expect((await server.call(PLATFORM_KEY, 'DELETE', `/organizations/${owner}`)).data.error.code).toBe('confirmation_required')
    expect((await server.call(PLATFORM_KEY, 'DELETE', `/organizations/${owner}?confirm=${owner}`)).status).toBe(200)
    for (const [table, rows] of Object.entries(await ownerRows())) expect(rows, table).toEqual([])
    expect(await others()).toEqual(before)
    expect((await server.call(ownerKey, 'GET', '/agents')).status).toBe(401)
  })
})
