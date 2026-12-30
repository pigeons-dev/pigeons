import { pageSize } from '../utils/cursor.js'
import { Router } from 'express'
import { z } from 'zod'
import { and, eq, desc, isNotNull, lt, sql } from 'drizzle-orm'
import { sequences, sequenceSteps, sequenceEnrollments, contacts, jobs } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { organizationOf } from '../middleware/context.js'
import { generateId } from '../utils/id.js'
import { resolveSender } from '../services/domain-policy.js'
import { NotFoundError, ValidationError } from '../utils/errors.js'
import { renderTemplate } from '../services/template-renderer.js'
import { findTemplate } from '../services/templates.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

/** What the worker understands. Anything else would be no delay at all, and the next email would go out at once */
const DELAY = /^[1-9]\d{0,5}[smhd](?![\s\S])/

const stepSchema = z.object({
  type: z.enum(['email', 'delay', 'condition']),
  topicId: z.string().optional(),
  templateId: z.string().optional(),
  templateData: z.record(z.string(), z.unknown()).optional(),
  subject: z.string().optional(),
  delayDuration: z.string().regex(DELAY, 'A delay is a number and s, m, h or d, such as 30m, 12h or 1d').optional(),
  condition: z.record(z.string(), z.unknown()).optional(),
})

const createSequenceSchema = z.object({
  name: z.string().min(1),
  trigger: z.object({
    event: z.string(),
    filter: z.record(z.string(), z.unknown()).optional(),
  }).optional(),
  steps: z.array(stepSchema).optional(),
})

const updateSequenceSchema = z.object({
  name: z.string().min(1).optional(),
  trigger: z.object({
    event: z.string(),
    filter: z.record(z.string(), z.unknown()).optional(),
  }).optional(),
  steps: z.array(stepSchema).optional(),
})

type NewStep = Omit<typeof sequenceSteps.$inferInsert, 'sequenceId'>

/** Puts new steps in the place of the old ones. Whoever is on the way goes on at the same place in the new ones. */
async function replaceSteps(db: DB, organizationId: string, sequenceId: string, steps: NewStep[]): Promise<void> {
  const old = await db.select().from(sequenceSteps).where(inOrganization(sequenceSteps, organizationId, eq(sequenceSteps.sequenceId, sequenceId)))
  await db.delete(sequenceSteps).where(inOrganization(sequenceSteps, organizationId, eq(sequenceSteps.sequenceId, sequenceId)))
  if (steps.length > 0) await db.insert(sequenceSteps).values(steps.map((step) => ({ ...step, sequenceId })))
  for (const { id, position } of old) {
    const next = steps[position]?.id
    const here = and(eq(sequenceEnrollments.currentStepId, id), eq(sequenceEnrollments.status, 'active'))
    if (next) {
      await db.update(sequenceEnrollments).set({ currentStepId: next }).where(inOrganization(sequenceEnrollments, organizationId, here))
      await db
        .update(jobs)
        .set({ payload: sql`json_set(${jobs.payload}, '$.stepId', ${next})` })
        .where(inOrganization(jobs, organizationId, eq(jobs.type, 'process_sequence_step'), eq(jobs.status, 'pending'), sql`json_extract(${jobs.payload}, '$.stepId') = ${id}`))
      continue
    }
    // The sequence is shorter now, so they are through
    const through = await db.update(sequenceEnrollments).set({ status: 'completed', completedAt: new Date().toISOString() }).where(inOrganization(sequenceEnrollments, organizationId, here)).returning({ id: sequenceEnrollments.id })
    if (through.length === 0) continue
    const [{ stats }] = await db.select({ stats: sequences.stats }).from(sequences).where(inOrganization(sequences, organizationId, eq(sequences.id, sequenceId)))
    await db
      .update(sequences)
      .set({ stats: { ...stats, active: stats.active - through.length, completed: stats.completed + through.length } })
      .where(inOrganization(sequences, organizationId, eq(sequences.id, sequenceId)))
  }
}

/** A step that came due while the sequence was paused was not carried out. It is now, and nobody stays behind. */
async function continueEnrollments(db: DB, organizationId: string, sequenceId: string): Promise<void> {
  const waiting = await db
    .select({ id: sequenceEnrollments.id, stepId: sequenceEnrollments.currentStepId })
    .from(sequenceEnrollments)
    .where(
      inOrganization(
        sequenceEnrollments, organizationId, eq(sequenceEnrollments.sequenceId, sequenceId), eq(sequenceEnrollments.status, 'active'), isNotNull(sequenceEnrollments.currentStepId),
        // cross-organization: ids of enrollments, which are unique on the server
        sql`${sequenceEnrollments.id} not in (select json_extract(${jobs.payload}, '$.enrollmentId') from ${jobs} where ${jobs.type} = 'process_sequence_step' and ${jobs.status} in ('pending', 'running'))`,
      ),
    )
  for (let at = 0; at < waiting.length; at += 100) {
    await db.insert(jobs).values(
      waiting.slice(at, at + 100).map(({ id, stepId }) => ({ organizationId, id: generateId('job'), type: 'process_sequence_step', payload: { enrollmentId: id, stepId } })),
    )
  }
}

export function createSequenceRoutes(db: DB, config: Config): Router {
  const router = Router()

  /** The steps as they are stored, each template found by its id or slug */
  const prepared = (organizationId: string, steps: Array<z.infer<typeof stepSchema>>): Promise<NewStep[]> =>
    Promise.all(
      steps.map(async (step, position) => ({
        organizationId,
        id: generateId('sequenceStep'),
        position,
        type: step.type,
        topicId: step.topicId ?? null,
        templateId: step.templateId ? (await findTemplate(db, organizationId, step.templateId)).id : null,
        templateData: step.templateData ?? null,
        subject: step.subject ?? null,
        delayDuration: step.delayDuration ?? null,
        condition: step.condition ?? null,
      })),
    )

  router.post('/', async (req, res, next) => {
    try {
      const body = createSequenceSchema.parse(req.body)
      const steps = await prepared(organizationOf(req), body.steps ?? [])
      const id = generateId('sequence')

      await db.insert(sequences).values({
        organizationId: organizationOf(req),
        id,
        name: body.name,
        trigger: body.trigger ?? null,
      })

      if (steps.length > 0) await db.insert(sequenceSteps).values(steps.map((step) => ({ ...step, sequenceId: id })))

      const [created] = await db.select().from(sequences).where(inOrganization(sequences, organizationOf(req), eq(sequences.id, id))).limit(1)
      const stored = await db.select().from(sequenceSteps).where(inOrganization(sequenceSteps, organizationOf(req), eq(sequenceSteps.sequenceId, id))).orderBy(sequenceSteps.position)
      res.status(201).json({ ...created, steps: stored })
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
      if (cursor) conditions.push(lt(sequences.createdAt, cursor))
      if (status) conditions.push(eq(sequences.status, status as any))

      const data = await db
        .select()
        .from(sequences)
        .where(inOrganization(sequences, organizationOf(req), ...conditions))
        .orderBy(desc(sequences.createdAt))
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
      const [sequence] = await db
        .select()
        .from(sequences)
        .where(inOrganization(sequences, organizationOf(req), eq(sequences.id, req.params.id)))
        .limit(1)

      if (!sequence) throw new NotFoundError('Sequence', req.params.id)

      const steps = await db
        .select()
        .from(sequenceSteps)
        .where(inOrganization(sequenceSteps, organizationOf(req), eq(sequenceSteps.sequenceId, sequence.id)))
        .orderBy(sequenceSteps.position)

      res.json({ ...sequence, steps })
    } catch (err) {
      next(err)
    }
  })

  router.patch('/:id', async (req, res, next) => {
    try {
      const body = updateSequenceSchema.parse(req.body)

      const [existing] = await db
        .select()
        .from(sequences)
        .where(inOrganization(sequences, organizationOf(req), eq(sequences.id, req.params.id)))
        .limit(1)

      if (!existing) throw new NotFoundError('Sequence', req.params.id)
      if (existing.status === 'active') {
        throw new ValidationError('Pause the sequence before updating')
      }

      const changed = body.steps && (await prepared(organizationOf(req), body.steps))
      const updates: Record<string, unknown> = {}
      if (body.name !== undefined) updates.name = body.name
      if (body.trigger !== undefined) updates.trigger = body.trigger

      if (Object.keys(updates).length > 0) {
        await db.update(sequences).set(updates).where(inOrganization(sequences, organizationOf(req), eq(sequences.id, existing.id)))
      }

      if (changed) await replaceSteps(db, organizationOf(req), existing.id, changed)

      const [updated] = await db.select().from(sequences).where(inOrganization(sequences, organizationOf(req), eq(sequences.id, existing.id))).limit(1)
      const steps = await db.select().from(sequenceSteps).where(inOrganization(sequenceSteps, organizationOf(req), eq(sequenceSteps.sequenceId, existing.id))).orderBy(sequenceSteps.position)
      res.json({ ...updated, steps })
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/activate', async (req, res, next) => {
    try {
      const [sequence] = await db
        .select()
        .from(sequences)
        .where(inOrganization(sequences, organizationOf(req), eq(sequences.id, req.params.id)))
        .limit(1)

      if (!sequence) throw new NotFoundError('Sequence', req.params.id)
      if (sequence.status === 'active') {
        throw new ValidationError('Sequence is already active')
      }

      const steps = await db
        .select()
        .from(sequenceSteps)
        .where(inOrganization(sequenceSteps, organizationOf(req), eq(sequenceSteps.sequenceId, sequence.id)))

      if (steps.length === 0) {
        throw new ValidationError('Sequence must have at least one step')
      }
      // Its emails come from the organization's default sender, so there has to be one
      if (steps.some((step) => step.type === 'email')) await resolveSender(db, config, organizationOf(req))
      for (const step of steps) {
        if (step.type !== 'email') continue
        if (!step.templateId) throw new ValidationError(`Give step ${step.position + 1} a templateId first. Without a template its emails would be empty`)
        const template = await findTemplate(db, organizationOf(req), step.templateId)
        await renderTemplate(template.body, step.templateData ?? {}, organizationOf(req))
      }

      await db.update(sequences).set({ status: 'active' }).where(inOrganization(sequences, organizationOf(req), eq(sequences.id, sequence.id)))

      await continueEnrollments(db, organizationOf(req), sequence.id)

      const [updated] = await db.select().from(sequences).where(inOrganization(sequences, organizationOf(req), eq(sequences.id, sequence.id))).limit(1)
      res.json({ ...updated, steps })
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/pause', async (req, res, next) => {
    try {
      const [sequence] = await db
        .select()
        .from(sequences)
        .where(inOrganization(sequences, organizationOf(req), eq(sequences.id, req.params.id)))
        .limit(1)

      if (!sequence) throw new NotFoundError('Sequence', req.params.id)
      if (sequence.status !== 'active') {
        throw new ValidationError('Only active sequences can be paused')
      }

      await db.update(sequences).set({ status: 'paused' }).where(inOrganization(sequences, organizationOf(req), eq(sequences.id, sequence.id)))

      const [updated] = await db.select().from(sequences).where(inOrganization(sequences, organizationOf(req), eq(sequences.id, sequence.id))).limit(1)
      res.json(updated)
    } catch (err) {
      next(err)
    }
  })

  router.post('/:id/enroll', async (req, res, next) => {
    try {
      const { contactId } = z.object({ contactId: z.string() }).parse(req.body)

      const [sequence] = await db
        .select()
        .from(sequences)
        .where(inOrganization(sequences, organizationOf(req), eq(sequences.id, req.params.id)))
        .limit(1)

      if (!sequence) throw new NotFoundError('Sequence', req.params.id)
      if (sequence.status !== 'active') {
        throw new ValidationError('Can only enroll contacts in active sequences')
      }

      const [contact] = await db
        .select()
        .from(contacts)
        .where(inOrganization(contacts, organizationOf(req), eq(contacts.id, contactId)))
        .limit(1)

      if (!contact) throw new NotFoundError('Contact', contactId)

      const steps = await db
        .select()
        .from(sequenceSteps)
        .where(inOrganization(sequenceSteps, organizationOf(req), eq(sequenceSteps.sequenceId, sequence.id)))
        .orderBy(sequenceSteps.position)
        .limit(1)

      const enrollmentId = generateId('sequenceEnrollment')
      await db.insert(sequenceEnrollments).values({
        organizationId: organizationOf(req),
        id: enrollmentId,
        sequenceId: sequence.id,
        contactId,
        currentStepId: steps[0]?.id ?? null,
      })

      const currentStats = sequence.stats
      await db.update(sequences).set({
        stats: { ...currentStats, enrolled: currentStats.enrolled + 1, active: currentStats.active + 1 },
      }).where(inOrganization(sequences, organizationOf(req), eq(sequences.id, sequence.id)))

      if (steps[0]) {
        await db.insert(jobs).values({
          organizationId: organizationOf(req),
          id: generateId('job'),
          type: 'process_sequence_step',
          payload: { enrollmentId, stepId: steps[0].id },
        })
      }

      const [enrollment] = await db
        .select()
        .from(sequenceEnrollments)
        .where(inOrganization(sequenceEnrollments, organizationOf(req), eq(sequenceEnrollments.id, enrollmentId)))
        .limit(1)

      res.status(201).json(enrollment)
    } catch (err) {
      next(err)
    }
  })

  router.get('/:id/enrollments', async (req, res, next) => {
    try {
      const [sequence] = await db
        .select()
        .from(sequences)
        .where(inOrganization(sequences, organizationOf(req), eq(sequences.id, req.params.id)))
        .limit(1)

      if (!sequence) throw new NotFoundError('Sequence', req.params.id)

      const limit = pageSize(req.query.limit)
      const cursor = req.query.cursor as string | undefined
      const status = req.query.status as string | undefined

      const conditions = [eq(sequenceEnrollments.sequenceId, sequence.id)]
      if (cursor) conditions.push(lt(sequenceEnrollments.enrolledAt, cursor))
      if (status) conditions.push(eq(sequenceEnrollments.status, status as any))

      const data = await db
        .select()
        .from(sequenceEnrollments)
        .where(inOrganization(sequenceEnrollments, organizationOf(req), ...conditions))
        .orderBy(desc(sequenceEnrollments.enrolledAt))
        .limit(limit + 1)

      const hasMore = data.length > limit
      if (hasMore) data.pop()

      res.json({
        data,
        has_more: hasMore,
        next_cursor: hasMore ? data[data.length - 1].enrolledAt : null,
      })
    } catch (err) {
      next(err)
    }
  })

  return router
}
