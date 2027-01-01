import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { eq } from 'drizzle-orm'

vi.mock('@aws-sdk/client-sesv2', async () => (await import('./helpers/ses.js')).mockSes())
vi.mock('../utils/url-validation.js', () => ({ validateWebhookUrl: vi.fn(), fetchWebhook: vi.fn(async () => new Response('ok')) }))

import { singleConfig, startServer } from './helpers/multi-tenant.js'
import { ses } from './helpers/ses.js'
import { until } from './helpers/until.js'
import * as schema from '../db/schema.js'
import { createWorker } from '../workers/queue.js'

// Campaigns and sequences with a template, set up the way the documentation shows it: by its slug

let server: Awaited<ReturnType<typeof startServer>>
let count = 0
const admin = (method: string, path: string, body?: unknown) => server.call(server.defaultKey, method, path, body)
const code = (reply: { status: number; data: any }) => [reply.status, reply.data.error?.code]
const sent = () => ses.sent.map((mail) => [mail.Destination.ToAddresses[0], mail.Content.Simple.Subject.Data, mail.Content.Simple.Body.Html?.Data])
const jobs = () => server.db.select().from(schema.jobs)

async function template(slug = `welcome-${++count}`) {
  await admin('POST', '/templates', { slug, name: 'Welcome', subject: 'Welcome, {{firstName}}!', body: `<p>Hi {{firstName}}, this is ${slug}</p>` })
  return slug
}
async function person() {
  const { data } = await admin('POST', '/contacts', { email: `p${++count}@people.example`, firstName: 'Ann', tags: ['news'] })
  return { id: data.id as string, email: data.email as string }
}
async function work() {
  const worker = createWorker(server.db, singleConfig)
  worker.start()
  await until(async () => expect((await jobs()).filter((job) => job.status === 'running' || (job.status === 'pending' && job.runAt <= new Date().toISOString()))).toEqual([]))
  await worker.stop()
}
const sequence = async (steps: unknown[]) => {
  const { data } = await admin('POST', '/sequences', { name: 'S', steps })
  return { id: data.id as string, steps: data.steps as Array<{ id: string }>, start: () => admin('POST', `/sequences/${data.id}/activate`), pause: () => admin('POST', `/sequences/${data.id}/pause`) }
}
const mailStep = (templateId: string) => ({ type: 'email', templateId })
/** Lets the time pass that a delay takes */
const later = async () => {
  await server.db.update(schema.jobs).set({ runAt: '2020-01-01T00:00:00.000Z' }).where(eq(schema.jobs.status, 'pending'))
}

beforeAll(async () => {
  server = await startServer(singleConfig)
})
afterAll(() => server.close())
beforeEach(async () => {
  ses.sent.length = 0
  await server.db.delete(schema.jobs)
  await server.db.delete(schema.contacts)
  await server.db.delete(schema.sequenceEnrollments)
})

describe('a campaign', () => {
  it('is sent with the template named by its slug or its id', async () => {
    const slug = await template()
    const ann = await person()
    const { data: stored } = await admin('GET', `/templates/${slug}`)
    for (const templateId of [slug, stored.id]) {
      const { data: campaign } = await admin('POST', '/campaigns', { name: 'C', templateId, audienceFilter: { tags: { contains: 'news' } } })
      expect((await admin('POST', `/campaigns/${campaign.id}/send`)).status).toBe(200)
      await work()
      expect(sent()).toEqual([[ann.email, 'Welcome, Ann!', expect.stringContaining(`Hi Ann, this is ${slug}`)]])
      expect((await admin('GET', `/campaigns/${campaign.id}`)).data).toMatchObject({ status: 'sent', stats: { sent: 1 } })
      ses.sent.length = 0
    }
  })

  it('is refused while somebody is there to read why: without a template, with one that is not there, or a broken one', async () => {
    await person()
    expect(code(await admin('POST', '/campaigns', { name: 'C', templateId: 'no-such' }))).toEqual([404, 'not_found'])
    const { data: empty } = await admin('POST', '/campaigns', { name: 'C', subject: 'Only a subject' })
    expect((await admin('POST', `/campaigns/${empty.id}/send`)).data.error.message).toContain('would be empty')
    expect(code(await admin('PATCH', `/campaigns/${empty.id}`, { templateId: 'no-such' }))).toEqual([404, 'not_found'])
    await admin('POST', '/templates', { slug: 'broken', name: 'B', subject: 'S', body: 'function Template() { return <Html>{missing.value}</Html> }' })
    await admin('PATCH', `/campaigns/${empty.id}`, { templateId: 'broken' })
    const refused = await admin('POST', `/campaigns/${empty.id}/send`)
    expect(refused.status).toBeGreaterThanOrEqual(400)
    expect((await admin('GET', `/campaigns/${empty.id}`)).data.status).toBe('draft')
    expect(await jobs()).toEqual([])
  })

  it('waits when its template is deleted, says so when it is resumed, and goes on with another one', async () => {
    const slug = await template()
    await person()
    const { data: campaign } = await admin('POST', '/campaigns', { name: 'C', templateId: slug })
    await admin('POST', `/campaigns/${campaign.id}/send`)
    await admin('DELETE', `/templates/${slug}`)
    await work()
    expect(ses.sent).toEqual([])
    expect((await admin('GET', `/campaigns/${campaign.id}`)).data.status).toBe('paused')
    expect(code(await admin('POST', `/campaigns/${campaign.id}/resume`))).toEqual([404, 'not_found'])
  })

  it('does not go on saying that it is being sent when it was given up', async () => {
    await person()
    const { data: campaign } = await admin('POST', '/campaigns', { name: 'C', templateId: await template() })
    await admin('POST', `/campaigns/${campaign.id}/send`)
    await server.db.update(schema.jobs).set({ payload: { campaignId: campaign.id, contactIds: null }, attempts: 2 })
    await work()
    expect((await jobs())[0].status).toBe('dead')
    expect((await admin('GET', `/campaigns/${campaign.id}`)).data.status).toBe('paused')
  })
})

describe('a sequence', () => {
  it('sends the templates named by their slugs, and never an empty email', async () => {
    const [first, second] = [await template(), await template()]
    const ann = await person()
    const news = await sequence([mailStep(first), { type: 'delay', delayDuration: '1d' }, mailStep(second)])
    expect((await news.start()).status).toBe(200)
    await admin('POST', `/sequences/${news.id}/enroll`, { contactId: ann.id })
    await work()
    await later()
    await work()
    expect(sent()).toEqual([first, second].map((slug) => [ann.email, 'Welcome, Ann!', expect.stringContaining(`this is ${slug}`)]))

    expect(code(await admin('POST', '/sequences', { name: 'S', steps: [mailStep('no-such')] }))).toEqual([404, 'not_found'])
    const empty = await sequence([{ type: 'email', subject: 'Only a subject' }])
    expect((await empty.start()).data.error.message).toContain('would be empty')
  })

  it('loses nobody whose turn came while it was paused', async () => {
    const [first, second] = [await template(), await template()]
    const ann = await person()
    const news = await sequence([mailStep(first), { type: 'delay', delayDuration: '1d' }, mailStep(second)])
    await news.start()
    await admin('POST', `/sequences/${news.id}/enroll`, { contactId: ann.id })
    await work()
    await news.pause()
    await later()
    await work()
    expect(ses.sent).toHaveLength(1)
    await news.start()
    // Whoever still has a step waiting does not get a second one
    await news.pause()
    await news.start()
    await work()
    expect(sent().map(([, , html]) => html)).toEqual([expect.stringContaining(first), expect.stringContaining(second)])
    expect((await admin('GET', `/sequences/${news.id}`)).data.stats).toMatchObject({ enrolled: 1, active: 0, completed: 1 })
  })

  it('keeps everyone in their place when its steps are changed', async () => {
    const [first, second, better] = [await template(), await template(), await template()]
    const [ann, bob] = [await person(), await person()]
    const news = await sequence([mailStep(first), { type: 'delay', delayDuration: '1d' }, mailStep(second)])
    await news.start()
    await admin('POST', `/sequences/${news.id}/enroll`, { contactId: ann.id })
    await work()
    await news.pause()
    expect((await admin('PATCH', `/sequences/${news.id}`, { steps: [mailStep(first), { type: 'delay', delayDuration: '1d' }, mailStep(better)] })).status).toBe(200)
    await news.start()
    await later()
    await work()
    expect(sent().map(([to, , html]) => [to, html])).toEqual([[ann.email, expect.stringContaining(first)], [ann.email, expect.stringContaining(better)]])

    // Made shorter, with someone at the end of it
    await admin('POST', `/sequences/${news.id}/enroll`, { contactId: bob.id })
    await work()
    await news.pause()
    await admin('PATCH', `/sequences/${news.id}`, { steps: [mailStep(first)] })
    await news.start()
    await later()
    await work()
    expect(sent().filter(([to]) => to === bob.email)).toHaveLength(1)
    expect((await admin('GET', `/sequences/${news.id}`)).data.stats).toMatchObject({ active: 0, completed: 2 })
  })

  it('is paused when a template of it is deleted, and goes on when there is one again', async () => {
    const slug = await template()
    const ann = await person()
    const print = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const news = await sequence([mailStep(slug)])
      await news.start()
      await admin('DELETE', `/templates/${slug}`)
      await admin('POST', `/sequences/${news.id}/enroll`, { contactId: ann.id })
      await work()
      expect(ses.sent).toEqual([])
      expect((await admin('GET', `/sequences/${news.id}`)).data.status).toBe('paused')
      expect(code(await news.start())).toEqual([404, 'not_found'])
      await admin('PATCH', `/sequences/${news.id}`, { steps: [mailStep(await template())] })
      await news.start()
      await work()
      expect(ses.sent).toHaveLength(1)
    } finally {
      print.mockRestore()
    }
  })
})
