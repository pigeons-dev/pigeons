import { pageSize } from '../utils/cursor.js'
import { Router } from 'express'
import { z } from 'zod'
import { eq, desc, lt, sql } from 'drizzle-orm'
import { campaigns, contacts, emails, jobs } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { organizationOf } from '../middleware/context.js'
import { generateId } from '../utils/id.js'
import { NotFoundError, ValidationError } from '../utils/errors.js'
import { requireOwnDomain, resolveSender } from '../services/domain-policy.js'
import { fireWebhooks } from '../services/webhook-service.js'
import { audienceFilterSchema, matchAudienceFilter } from '../services/audience-filter.js'
import { renderTemplate } from '../services/template-renderer.js'
import { findTemplate } from '../services/templates.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const createCampaignSchema = z.object({
  name: z.string().min(1),
  subject: z.string().optional(),
  topicId: z.string().optional(),
  templateId: z.string().optional(),
  templateData: z.record(z.string(), z.unknown()).optional(),
  fromName: z.string().optional(),
  fromEmail: z.string().email().optional(),
  audienceFilter: audienceFilterSchema.optional(),
  scheduledAt: z.string().datetime().optional(),
})

const updateCampaignSchema = z.object({
  name: z.string().min(1).optional(),
  subject: z.string().optional(),
  topicId: z.string().optional(),
  templateId: z.string().optional(),
  templateData: z.record(z.string(), z.unknown()).optional(),
  fromName: z.string().optional(),
  fromEmail: z.string().email().optional(),
  audienceFilter: audienceFilterSchema.optional(),
  scheduledAt: z.string().datetime().optional(),
})

export function createCampaignRoutes(db: DB, config: Config): Router {
  const router = Router()

  /** Finds what would stop a campaign now, while somebody is there to read it, and not later in the background */
  async function requireSendable(organizationId: string, campaign: typeof campaigns.$inferSelect): Promise<void> {
    if (!campaign.templateId) throw new ValidationError('Give the campaign a templateId first. Without a template its emails would be empty')
    const template = await findTemplate(db, organizationId, campaign.templateId)
    await renderTemplate(template.body, campaign.templateData ?? {}, organizationId)
    await resolveSender(db, config, organizationId, campaign.fromEmail)
  }

  router.post('/', async (req, res, next) => {
    try {
      const body = createCampaignSchema.parse(req.body)
      if (body.fromEmail) await requireOwnDomain(db, config, organizationOf(req), body.fromEmail)
      const template = body.templateId ? await findTemplate(db, organizationOf(req), body.templateId) : null
      const id = generateId('campaign')

      await db.insert(campaigns).values({
        organizationId: organizationOf(req),
        id,
        name: body.name,
        subject: body.subject ?? null,
        topicId: body.topicId ?? null,
        templateId: template?.id ?? null,
        templateData: body.templateData ?? null,
        fromName: body.fromName ?? null,
        fromEmail: body.fromEmail ?? null,
        audienceFilter: body.audienceFilter ?? null,
        scheduledAt: body.scheduledAt ?? null,
      })

      const [created] = await db.select().from(campaigns).where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, id))).limit(1)
      res.status(201).json(created)
    } catch (err) {
      next(err)
    }
  })

  router.get('/', async (req, res, next) => {
    try {
      const limit = pageSize(req.query.limit)
      const cursor = req.query.cursor as string | undefined
      const status = req.query.status as string | undefined

      const conditions = []
      if (cursor) conditions.push(lt(campaigns.createdAt, cursor))
      if (status) conditions.push(eq(campaigns.status, status as any))

      const data = await db
        .select()
        .from(campaigns)
        .where(inOrganization(campaigns, organizationOf(req), ...conditions))
        .orderBy(desc(campaigns.createdAt))
        .limit(limit + 1)

      const hasMore = data.length > limit
      if (hasMore) data.pop()

      res.json({
        data,
        has_more: hasMore,
        next_cursor: hasMore ? data[data.length - 1].createdAt : null,
      })
    } catch (err) {
      next(err)
    }
  })

  router.get('/:id', async (req, res, next) => {
    try {
      const [campaign] = await db
        .select()
        .from(campaigns)
        .where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, req.params.id)))
        .limit(1)

      if (!campaign) throw new NotFoundError('Campaign', req.params.id)
      res.json(campaign)
    } catch (err) {
      next(err)
    }
  })

  router.patch('/:id', async (req, res, next) => {
    try {
      const body = updateCampaignSchema.parse(req.body)
      if (body.fromEmail) await requireOwnDomain(db, config, organizationOf(req), body.fromEmail)

      const [existing] = await db
        .select()
        .from(campaigns)
        .where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, req.params.id)))
        .limit(1)

      if (!existing) throw new NotFoundError('Campaign', req.params.id)
      if (existing.status !== 'draft') {
        throw new ValidationError('Only draft campaigns can be updated')
      }

      const updates: Record<string, unknown> = {}
      if (body.name !== undefined) updates.name = body.name
      if (body.subject !== undefined) updates.subject = body.subject
      if (body.topicId !== undefined) updates.topicId = body.topicId
      if (body.templateId !== undefined) updates.templateId = (await findTemplate(db, organizationOf(req), body.templateId)).id
      if (body.templateData !== undefined) updates.templateData = body.templateData
      if (body.fromName !== undefined) updates.fromName = body.fromName
      if (body.fromEmail !== undefined) updates.fromEmail = body.fromEmail
      if (body.audienceFilter !== undefined) updates.audienceFilter = body.audienceFilter
      if (body.scheduledAt !== undefined) updates.scheduledAt = body.scheduledAt

      await db.update(campaigns).set(updates).where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, existing.id)))

      const [updated] = await db.select().from(campaigns).where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, existing.id))).limit(1)
      res.json(updated)
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/send', async (req, res, next) => {
    try {
      const [campaign] = await db
        .select()
        .from(campaigns)
        .where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, req.params.id)))
        .limit(1)

      if (!campaign) throw new NotFoundError('Campaign', req.params.id)
      if (campaign.status !== 'draft' && campaign.status !== 'scheduled') {
        throw new ValidationError(`Cannot send campaign with status '${campaign.status}'`)
      }
      await requireSendable(organizationOf(req), campaign)

      const allContacts = await db.select().from(contacts).where(inOrganization(contacts, organizationOf(req)))
      const audience = campaign.audienceFilter
        ? allContacts.filter((c) => matchAudienceFilter(c, campaign.audienceFilter!))
        : allContacts
      const eligible = audience.filter((c) => !c.unsubscribed && !c.bounced && !c.complained)

      if (eligible.length === 0) {
        throw new ValidationError('No eligible contacts match the audience filter')
      }

      const scheduledAt = req.body?.scheduledAt ?? campaign.scheduledAt
      const newStatus = scheduledAt ? 'scheduled' : 'sending'

      await db.update(campaigns).set({
        status: newStatus,
        scheduledAt: scheduledAt ?? null,
        startedAt: scheduledAt ? null : new Date().toISOString(),
        stats: { total: eligible.length, sent: 0, delivered: 0, bounced: 0, complained: 0, failed: 0, opened: 0 },
      }).where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, campaign.id)))

      await db.insert(jobs).values({
        organizationId: organizationOf(req),
        id: generateId('job'),
        type: 'send_campaign',
        payload: {
          campaignId: campaign.id,
          contactIds: eligible.map((c) => c.id),
        },
        runAt: scheduledAt ?? new Date().toISOString(),
      })

      if (!scheduledAt) await fireWebhooks(db, organizationOf(req), 'campaign.sent', { campaign_id: campaign.id, total: eligible.length })
      const [updated] = await db.select().from(campaigns).where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, campaign.id))).limit(1)
      res.json(updated)
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/cancel', async (req, res, next) => {
    try {
      const [campaign] = await db
        .select()
        .from(campaigns)
        .where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, req.params.id)))
        .limit(1)

      if (!campaign) throw new NotFoundError('Campaign', req.params.id)
      if (campaign.status !== 'sending' && campaign.status !== 'scheduled') {
        throw new ValidationError(`Cannot cancel campaign with status '${campaign.status}'`)
      }

      await db.update(campaigns).set({ status: 'cancelled' }).where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, campaign.id)))

      const [updated] = await db.select().from(campaigns).where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, campaign.id))).limit(1)
      res.json(updated)
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/pause', async (req, res, next) => {
    try {
      const [campaign] = await db
        .select()
        .from(campaigns)
        .where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, req.params.id)))
        .limit(1)

      if (!campaign) throw new NotFoundError('Campaign', req.params.id)
      if (campaign.status !== 'sending') {
        throw new ValidationError('Only sending campaigns can be paused')
      }

      await db.update(campaigns).set({ status: 'paused' }).where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, campaign.id)))

      const [updated] = await db.select().from(campaigns).where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, campaign.id))).limit(1)
      res.json(updated)
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/resume', async (req, res, next) => {
    try {
      const [campaign] = await db
        .select()
        .from(campaigns)
        .where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, req.params.id)))
        .limit(1)

      if (!campaign) throw new NotFoundError('Campaign', req.params.id)
      if (campaign.status !== 'paused') {
        throw new ValidationError('Only paused campaigns can be resumed')
      }
      await requireSendable(organizationOf(req), campaign)

      // Everyone the campaign is for, less those it already wrote to
      const written = await db
        .select({ to: emails.to })
        .from(emails)
        .where(inOrganization(emails, organizationOf(req), sql`json_extract(${emails.tags}, '$[0]') = 'campaign'`, sql`json_extract(${emails.tags}, '$[1]') = ${campaign.id}`))
      const done = new Set(written.flatMap(({ to }) => to as string[]))
      const everyone = await db.select().from(contacts).where(inOrganization(contacts, organizationOf(req)))
      const remaining = (campaign.audienceFilter ? everyone.filter((c) => matchAudienceFilter(c, campaign.audienceFilter!)) : everyone)
        .filter((c) => !c.unsubscribed && !c.bounced && !c.complained && !done.has(c.email))

      await db.update(campaigns).set({ status: 'sending' }).where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, campaign.id)))

      await db.insert(jobs).values({
        organizationId: organizationOf(req),
        id: generateId('job'),
        type: 'send_campaign',
        payload: { campaignId: campaign.id, contactIds: remaining.map((c) => c.id) },
      })

      const [updated] = await db.select().from(campaigns).where(inOrganization(campaigns, organizationOf(req), eq(campaigns.id, campaign.id))).limit(1)
      res.json(updated)
    } catch (err) {
      next(err)
    }
  })

  return router
}
