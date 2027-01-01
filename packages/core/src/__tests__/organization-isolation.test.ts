import { readFileSync, writeFileSync } from 'node:fs'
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
import { createOrganizationRoutes, createOwnOrganizationRoutes, createRuleRoutes } from '../routes/organizations.js'
import { createAuditRoutes } from '../routes/audit.js'
import { createAgentRoutes } from '../routes/agents.js'
import { createApiKeyRoutes, createOwnApiKeyRoute } from '../routes/api-keys.js'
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
let junkKey: string
/** Keys of organization A that may do less than its admin key */
const lesser = { reader: '', topicsOnly: '', watcher: '' }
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
  const sent = await make(`/agents/atlas/messages`, { to: 'x@alpha.example', subject: 'Secret', text: 'Secret', attachments: [{ filename: 'secret.txt', content: Buffer.from('Secret figures').toString('base64') }] })
  ids.message = sent.id
  ids.attachment = sent.attachments[0].id
  const later = await server.call(ownerKey, 'POST', '/agents/atlas/messages', { to: 'x@alpha.example', subject: 'Later', text: 'Secret plans', scheduledAt: new Date(Date.now() + 86_400_000).toISOString() })
  expect(later.status, JSON.stringify(later.data)).toBe(202)
  ids.scheduled = later.data.scheduledId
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

  // An agent that has nothing to do with any of the above, and two admin keys that may do less
  await make('/agents', { handle: 'watcher' })
  lesser.watcher = (await make('/api-keys', { name: 'watcher', agent: 'watcher' })).key
  lesser.reader = (await make('/api-keys', { name: 'reader', readOnly: true })).key
  lesser.topicsOnly = (await make('/api-keys', { name: 'topics', scopes: ['topics:read'] })).key
  // An organization of its own for requests that make no sense, so that nothing above is touched by them
  junkKey = (await server.call(PLATFORM_KEY, 'POST', '/organizations', { name: 'Junk' })).data.apiKey
  // Used once, as a key in use is: one that never worked is told to wait when wrong keys come from its address
  for (const key of Object.values(lesser)) expect((await server.call(key, 'GET', '/api-keys/self')).status).toBe(200)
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

/** The same, without the time a key was last used: asking with a key of the organization itself moves that, and nothing else may move. */
async function ownerRowsButUse() {
  const rows = await ownerRows()
  return { ...rows, api_keys: (rows.api_keys as Array<Record<string, unknown>>).map((key) => ({ ...key, lastUsedAt: null, updatedAt: null })) }
}

/** The names of the tables in which something differs, with what, so a failure says where to look. */
function differences(before: Record<string, unknown[]>, after: Record<string, unknown[]>) {
  return Object.keys(before)
    .filter((table) => JSON.stringify(before[table]) !== JSON.stringify(after[table]))
    .map((table) => `${table}: ${JSON.stringify(after[table].filter((row) => !before[table].some((old) => JSON.stringify(old) === JSON.stringify(row)))).slice(0, 600)}`)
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
  if (path.endsWith('/forward')) return { to: 'z@beta.example' }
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
          .replace(':attachmentId', ids.attachment)
          .replace(':scheduledId', ids.scheduled)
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

// ---------------------------------------------------------------------------
// The same routes, asked by someone of the organization itself who may not
// ---------------------------------------------------------------------------

/** Routers that take no id of a single thing first, or check who is asking by themselves */
const more: Array<{ prefix: string; router: Router }> = [
  { prefix: '/organization', router: createOwnOrganizationRoutes(db, multiConfig) },
  { prefix: '/audit', router: createAuditRoutes(db) },
]

interface Asked {
  method: string
  /** As the router knows it, for the name of the test */
  path: string
  /** With the ids of organization A's things filled in */
  url: string
  prefix: string
}

const fillIn = (path: string, first: string) =>
  path
    .replace(/^\/:\w+/, `/${first}`)
    .replace(':messageId', ids.message)
    .replace(':threadId', ids.thread)
    .replace(':taskId', ids.task)
    .replace(':slackMessageId', ids.slackMessage)
    .replace(':contact', ids.outside)
    .replace(':ruleId', ids.rule)
    .replace(':deliveryId', ids.delivery)
    .replace(':attachmentId', ids.attachment)
    .replace(':scheduledId', ids.scheduled)
    .replace(':change', 'pause')

/** Every route of the API with the first id each router knows. Built when a test runs: the ids exist only then. */
const everyRoute = (): Asked[] =>
  [...routers, ...more.map((entry) => ({ ...entry, id: () => [] as string[] }))].flatMap(({ prefix, router, id }) =>
    routesOf(router).map(({ method, path }) => ({ method, path, prefix, url: prefix + fillIn(path, id()[0] ?? 'none') })),
  )

const CONTENT = ['attachment', 'scheduled', 'message', 'thread', 'email', 'contact', 'template', 'campaign', 'sequence', 'webhook', 'approval', 'task', 'slackMessage', 'rule', 'organizationRule', 'suppression', 'delivery', 'outside'] as const

describe('every route of the API', () => {
  it('is in the lists above, so that a new router cannot go untested', () => {
    const source = readFileSync(new URL('../app.ts', import.meta.url), 'utf8')
    const mounted = [...source.matchAll(/api\.use\('(\/[a-z/-]+)'/g)].map((match) => match[1]).sort()
    expect(mounted.length).toBeGreaterThan(15)
    expect([...routers, ...more].map(({ prefix }) => prefix).concat('/organizations', '/api-keys/self').sort()).toEqual(mounted)
    for (const route of everyRoute()) expect(route.url, `${route.method} ${route.prefix}${route.path}`).not.toContain(':')
  })

  // The SDKs check every call they make against this list (contract/api-routes.json in their repository)
  it('has the routes that are written down for the SDKs', () => {
    const all = [...routers, ...more, { prefix: '/organizations', router: createOrganizationRoutes(db, multiConfig) }, { prefix: '/api-keys/self', router: createOwnApiKeyRoute() }]
    const routes = all.flatMap(({ prefix, router }) => routesOf(router).map(({ method, path }) => `${method} /v1${prefix}${path === '/' ? '' : path}`)).sort()
    const written = new URL('./api-routes.json', import.meta.url)
    // After a route was added or taken away on purpose: UPDATE_ROUTES=1 pnpm --filter @pigeons/core test, then copy the file to the SDKs
    if (process.env.UPDATE_ROUTES) writeFileSync(written, `${JSON.stringify({ routes }, null, 2)}\n`)
    expect(routes).toEqual(JSON.parse(readFileSync(written, 'utf8')).routes)
    expect(new Set(routes).size).toBe(routes.length)
  })

  it('changes nothing for a key that only reads', async () => {
    const before = await ownerRowsButUse()
    for (const { method, url, path } of everyRoute()) {
      if (method === 'GET') continue
      const reply = await server.call(lesser.reader, method, url, bodyFor(method, path))
      expect([`${method} ${url}`, reply.status, reply.data?.error?.code]).toEqual([`${method} ${url}`, 403, 'read_only_key'])
    }
    expect(differences(before, await ownerRowsButUse())).toEqual([])
  })

  it('is closed to a key whose scopes do not name it', async () => {
    const before = await ownerRowsButUse()
    for (const { method, url, path, prefix } of everyRoute()) {
      if ((prefix === '/topics' && method === 'GET') || (prefix === '/organization' && method === 'GET' && path === '/')) continue
      const reply = await server.call(lesser.topicsOnly, method, url, bodyFor(method, path))
      expect([`${method} ${url}`, reply.status], JSON.stringify(reply.data)).toEqual([`${method} ${url}`, 403])
    }
    expect(differences(before, await ownerRowsButUse())).toEqual([])
  })

  it('shows an agent nothing of another agent and lets it change nothing of the organization', async () => {
    const before = await ownerRowsButUse()
    const hidden = CONTENT.map((name) => ids[name])
    const opened: string[] = []
    for (const { method, url, path } of everyRoute()) {
      const reply = await server.call(lesser.watcher, method, url, bodyFor(method, path))
      const name = `${method} ${url}`
      expect(reply.status, `${name}: ${JSON.stringify(reply.data)}`).toBeLessThan(500)
      if (reply.status < 300) opened.push(name)
      // A refusal repeats the id that was asked for, and says nothing more
      const seen = reply.status < 300 ? JSON.stringify(reply.data) : ''
      for (const id of hidden) expect(seen.includes(id), `${name} shows ${id}`).toBe(false)
    }
    // What an agent's own key gets an answer from at all. Everything here is about itself
    expect(opened.sort()).toEqual(AGENT_MAY.sort())
    expect(differences(before, await ownerRowsButUse())).toEqual([])
  })

  it('is closed to the key of an organization where the platform key is needed, and to the platform key elsewhere', async () => {
    for (const { method, path } of routesOf(createOrganizationRoutes(db, multiConfig))) {
      const url = `/organizations${fillIn(path, owner).replace(':domain', 'alpha.example')}`
      for (const key of [ownerKey, lesser.watcher, lesser.reader]) {
        const reply = await server.call(key, method, url, method === 'GET' || method === 'DELETE' ? undefined : {})
        expect([`${method} ${url}`, reply.status]).toEqual([`${method} ${url}`, 403])
      }
    }
    for (const { method, url, path } of everyRoute()) {
      const reply = await server.call(PLATFORM_KEY, method, url, bodyFor(method, path))
      expect([`${method} ${url}`, reply.status], JSON.stringify(reply.data)).toEqual([`${method} ${url}`, 403])
    }
  })

  it('answers what it cannot read with a refusal, and never with a server error', async () => {
    const deep = JSON.parse('{"a":'.repeat(40) + '1' + '}'.repeat(40))
    const bodies: unknown[] = [[], 'text', 7, null, { to: { $ne: null }, id: ['a', 'b'], limit: -1 }, deep, { name: 'x'.repeat(100_000) }, { email: 'a@b.example', tags: 'not-a-list', scopes: {}, events: 5, steps: 'now', policy: [], limits: 'none' }]
    const strange = ['%00', '..%2f..%2fapi-keys', 'x'.repeat(3000), '%F0%9F%90%A6', "'%20OR%201=1--", '-1', 'null', '%7B%7D']
    const queries = ['?limit=1e99&cursor=%00', '?cursor=bm90LWEtY3Vyc29y', '?limit[]=1&limit[]=2', '?status[$ne]=x&label=%00', '?direction=sideways&thread_id=..']
    const failures: string[] = []
    for (const { method, path, prefix } of everyRoute()) {
      const asked: Array<[string, unknown]> = []
      if (path.includes(':')) for (const id of strange) asked.push([prefix + path.replace(/:\w+/g, id), method === 'GET' || method === 'DELETE' ? undefined : {}])
      if (method === 'GET') for (const query of queries) asked.push([prefix + fillIn(path, 'none') + query, undefined])
      else if (method !== 'DELETE') for (const body of bodies) asked.push([prefix + fillIn(path, 'none'), body])
      for (const [url, body] of asked) {
        const reply = await fetch(`${server.url}/v1${url}`, { method, headers: { 'x-api-key': junkKey, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
        if (reply.status >= 500) failures.push(`${method} ${url.slice(0, 80)} ${JSON.stringify(body)?.slice(0, 60)} -> ${reply.status}`)
      }
    }
    expect(failures).toEqual([])
  }, 60_000)

  // Last in this group: it uses up the wrong keys that this address may send in a minute
  it('refuses a request without a key, and with one that is wrong, cut short or of another kind', async () => {
    const wrong = [undefined, 'pgn_' + 'x'.repeat(40), ownerKey.slice(0, -1), 'pgn_a2a_' + 'x'.repeat(40), 'Bearer ' + ownerKey, '']
    for (const { method, url } of everyRoute()) {
      for (const key of wrong) {
        const reply = await fetch(`${server.url}/v1${url}`, { method, headers: { 'content-type': 'application/json', ...(key === undefined ? {} : { 'x-api-key': key }) }, body: method === 'GET' || method === 'DELETE' ? undefined : '{}' })
        // After thirty wrong keys the address is told to wait, which refuses just as well
        expect([401, 429], `${method} ${url} with ${key === undefined ? 'no key' : key.slice(0, 12)}`).toContain(reply.status)
        expect(Object.keys((await reply.json()) as object)).toEqual(['error'])
      }
    }
    // The key is read from its own header and from nowhere else
    expect([401, 429]).toContain((await fetch(`${server.url}/v1/agents?api_key=${ownerKey}&x-api-key=${ownerKey}`, { headers: { authorization: `Bearer ${ownerKey}` } })).status)
  })
})

/**
 * Everything that answers an agent's key when it asks with the ids of others. Each line is a decision: its own
 * approvals, its own mailboxes, and the name of its organization. A route that turns up here unasked is a leak.
 */
const AGENT_MAY = ['GET /approvals/', 'GET /inboxes/', 'GET /organization/']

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
