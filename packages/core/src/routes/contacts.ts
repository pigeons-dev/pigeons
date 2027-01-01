import { pageSize } from '../utils/cursor.js'
import { Router } from 'express'
import { z } from 'zod'
import { eq, desc, lt } from 'drizzle-orm'
import { contacts, subscriptionTopics } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { organizationOf } from '../middleware/context.js'
import { generateId } from '../utils/id.js'
import { NotFoundError, ConflictError, ValidationError } from '../utils/errors.js'
import { fireWebhooks } from '../services/webhook-service.js'
import type { DB } from '../db/index.js'

const createContactSchema = z.object({
  email: z.string().email(),
  firstName: z.string().max(255).optional(),
  lastName: z.string().max(255).optional(),
  tags: z.array(z.string()).optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
})

const updateContactSchema = z.object({
  firstName: z.string().max(255).optional(),
  lastName: z.string().max(255).optional(),
  tags: z.array(z.string()).optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
})

const batchCreateSchema = z.array(createContactSchema).min(1).max(1000)

export function createContactRoutes(db: DB): Router {
  const router = Router()

  router.post('/', async (req, res, next) => {
    try {
      const body = createContactSchema.parse(req.body)

      const [existing] = await db
        .select()
        .from(contacts)
        .where(inOrganization(contacts, organizationOf(req), eq(contacts.email, body.email)))
        .limit(1)

      if (existing) throw new ConflictError(`Contact with email '${body.email}' already exists`)

      const id = generateId('contact')
      await db.insert(contacts).values({
        organizationId: organizationOf(req),
        id,
        email: body.email,
        firstName: body.firstName ?? null,
        lastName: body.lastName ?? null,
        tags: body.tags ?? null,
        properties: body.properties ?? null,
      })

      const [created] = await db.select().from(contacts).where(inOrganization(contacts, organizationOf(req), eq(contacts.id, id))).limit(1)
      await fireWebhooks(db, organizationOf(req), 'contact.created', { contact_id: id, email: body.email })
      res.status(201).json(created)
    } catch (err) {
      next(err)
    }
  })

  router.post('/batch', async (req, res, next) => {
    try {
      const items = batchCreateSchema.parse(req.body)

      const results = []
      let created = 0
      let skipped = 0

      for (const item of items) {
        const [existing] = await db
          .select()
          .from(contacts)
          .where(inOrganization(contacts, organizationOf(req), eq(contacts.email, item.email)))
          .limit(1)

        if (existing) {
          skipped++
          continue
        }

        const id = generateId('contact')
        await db.insert(contacts).values({
          organizationId: organizationOf(req),
          id,
          email: item.email,
          firstName: item.firstName ?? null,
          lastName: item.lastName ?? null,
          tags: item.tags ?? null,
          properties: item.properties ?? null,
        })

        await fireWebhooks(db, organizationOf(req), 'contact.created', { contact_id: id, email: item.email })
        results.push({ id, email: item.email })
        created++
      }

      res.status(201).json({ created, skipped, contacts: results })
    } catch (err) {
      next(err)
    }
  })

  router.get('/', async (req, res, next) => {
    try {
      const limit = pageSize(req.query.limit)
      const cursor = req.query.cursor as string | undefined
      const tag = req.query.tag as string | undefined

      const conditions = []
      if (cursor) conditions.push(lt(contacts.createdAt, cursor))

      let data = await db
        .select()
        .from(contacts)
        .where(inOrganization(contacts, organizationOf(req), ...conditions))
        .orderBy(desc(contacts.createdAt))
        .limit(limit + 1)

      if (tag) {
        data = data.filter((c) => c.tags?.includes(tag))
      }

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

  router.get('/:idOrEmail', async (req, res, next) => {
    try {
      const param = req.params.idOrEmail
      const isId = param.startsWith('ctc_')

      const [contact] = await db
        .select()
        .from(contacts)
        .where(inOrganization(contacts, organizationOf(req), isId ? eq(contacts.id, param) : eq(contacts.email, param)))
        .limit(1)

      if (!contact) throw new NotFoundError('Contact', param)
      res.json(contact)
    } catch (err) {
      next(err)
    }
  })

  router.patch('/:idOrEmail', async (req, res, next) => {
    try {
      const param = req.params.idOrEmail
      const isId = param.startsWith('ctc_')
      const body = updateContactSchema.parse(req.body)

      const [existing] = await db
        .select()
        .from(contacts)
        .where(inOrganization(contacts, organizationOf(req), isId ? eq(contacts.id, param) : eq(contacts.email, param)))
        .limit(1)

      if (!existing) throw new NotFoundError('Contact', param)

      const updates: Record<string, unknown> = {}
      if (body.firstName !== undefined) updates.firstName = body.firstName
      if (body.lastName !== undefined) updates.lastName = body.lastName
      if (body.tags !== undefined) updates.tags = body.tags
      if (body.properties !== undefined) updates.properties = body.properties

      await db.update(contacts).set(updates).where(inOrganization(contacts, organizationOf(req), eq(contacts.id, existing.id)))

      const [updated] = await db.select().from(contacts).where(inOrganization(contacts, organizationOf(req), eq(contacts.id, existing.id))).limit(1)
      await fireWebhooks(db, organizationOf(req), 'contact.updated', { contact_id: existing.id, changed: Object.keys(updates) })
      res.json(updated)
    } catch (err) {
      next(err)
    }
  })

  router.delete('/:idOrEmail', async (req, res, next) => {
    try {
      const param = req.params.idOrEmail
      const isId = param.startsWith('ctc_')

      const [existing] = await db
        .select()
        .from(contacts)
        .where(inOrganization(contacts, organizationOf(req), isId ? eq(contacts.id, param) : eq(contacts.email, param)))
        .limit(1)

      if (!existing) throw new NotFoundError('Contact', param)

      await db.delete(contacts).where(inOrganization(contacts, organizationOf(req), eq(contacts.id, existing.id)))
      res.json({ id: existing.id, deleted: true })
    } catch (err) {
      next(err)
    }
  })

  router.post('/:idOrEmail/unsubscribe', async (req, res, next) => {
    try {
      const param = req.params.idOrEmail
      const isId = param.startsWith('ctc_')
      const topicId = req.body?.topicId as string | undefined

      const [existing] = await db
        .select()
        .from(contacts)
        .where(inOrganization(contacts, organizationOf(req), isId ? eq(contacts.id, param) : eq(contacts.email, param)))
        .limit(1)

      if (!existing) throw new NotFoundError('Contact', param)

      if (topicId) {
        const [topic] = await db.select().from(subscriptionTopics).where(inOrganization(subscriptionTopics, organizationOf(req), eq(subscriptionTopics.id, topicId))).limit(1)
        if (!topic) throw new NotFoundError('Topic', topicId)

        const current = (existing.unsubscribedTopics ?? []) as string[]
        if (!current.includes(topicId)) {
          await db.update(contacts).set({
            unsubscribedTopics: [...current, topicId],
          }).where(inOrganization(contacts, organizationOf(req), eq(contacts.id, existing.id)))
        }
      } else {
        await db.update(contacts).set({
          unsubscribed: true,
          unsubscribedAt: new Date().toISOString(),
        }).where(inOrganization(contacts, organizationOf(req), eq(contacts.id, existing.id)))
      }

      const [updated] = await db.select().from(contacts).where(inOrganization(contacts, organizationOf(req), eq(contacts.id, existing.id))).limit(1)
      await fireWebhooks(db, organizationOf(req), 'contact.unsubscribed', { contact_id: existing.id, ...(topicId ? { topic_id: topicId } : {}) })
      res.json(updated)
    } catch (err) {
      next(err)
    }
  })

  router.post('/:idOrEmail/resubscribe', async (req, res, next) => {
    try {
      const param = req.params.idOrEmail
      const isId = param.startsWith('ctc_')
      const topicId = req.body?.topicId as string | undefined

      const [existing] = await db
        .select()
        .from(contacts)
        .where(inOrganization(contacts, organizationOf(req), isId ? eq(contacts.id, param) : eq(contacts.email, param)))
        .limit(1)

      if (!existing) throw new NotFoundError('Contact', param)

      if (topicId) {
        const current = (existing.unsubscribedTopics ?? []) as string[]
        await db.update(contacts).set({
          unsubscribedTopics: current.filter((id) => id !== topicId),
        }).where(inOrganization(contacts, organizationOf(req), eq(contacts.id, existing.id)))
      } else {
        await db.update(contacts).set({
          unsubscribed: false,
          unsubscribedAt: null,
        }).where(inOrganization(contacts, organizationOf(req), eq(contacts.id, existing.id)))
      }

      const [updated] = await db.select().from(contacts).where(inOrganization(contacts, organizationOf(req), eq(contacts.id, existing.id))).limit(1)
      await fireWebhooks(db, organizationOf(req), 'contact.updated', { contact_id: existing.id, changed: ['unsubscribed'] })
      res.json(updated)
    } catch (err) {
      next(err)
    }
  })

  return router
}
