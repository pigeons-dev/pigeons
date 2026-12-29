import { pageSize } from '../utils/cursor.js'
import { Router } from 'express'
import { z } from 'zod'
import { eq, desc, lt } from 'drizzle-orm'
import { emails, jobs, templates } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { organizationOf } from '../middleware/context.js'
import { generateId } from '../utils/id.js'
import { NotFoundError, ValidationError } from '../utils/errors.js'
import { addresses, attachmentInputs, oneOrMoreAddresses, subjectLine } from '../utils/validation.js'
import { renderTemplate, interpolateSubject } from '../services/template-renderer.js'
import { resolveSender } from '../services/domain-policy.js'
import { admit } from '../services/sending.js'
import { shouldTrackOpens } from '../services/open-tracking.js'
import { ATTACHMENT_LIMITS, downloadHeaders, prepareAttachments, storeAttachments } from '../services/attachments.js'
import { emailFile } from '../services/message-files.js'
import { MAX_HEADERS, fitsHeader } from '../services/email-sender.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const sendEmailSchema = z.object({
  from: z.string().email().optional(),
  to: oneOrMoreAddresses,
  cc: addresses.optional(),
  bcc: addresses.optional(),
  subject: subjectLine.optional(),
  html: z.string().optional(),
  text: z.string().optional(),
  templateId: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  tags: z.array(z.string()).optional(),
  // Refused here, with a reason, and not by SES after the email was accepted
  headers: z
    .record(z.string(), z.string())
    .refine((headers) => Object.keys(headers).length <= MAX_HEADERS, `An email takes at most ${MAX_HEADERS} headers`)
    .refine((headers) => Object.entries(headers).every(([name, value]) => fitsHeader(name, value)), 'The name and value of a header are plain ASCII on one line, up to 996 characters together')
    .optional(),
  scheduledAt: z.string().datetime().optional(),
  trackOpens: z.boolean().optional(),
  attachments: attachmentInputs.optional(),
})

export function createEmailRoutes(db: DB, config: Config): Router {
  const router = Router()

  router.post('/', async (req, res, next) => {
    try {
      const body = sendEmailSchema.parse(req.body)

      let subject = body.subject ?? ''
      let html = body.html ?? null
      let text = body.text ?? null
      let templateId = body.templateId ?? null
      let templateData = body.data ?? null

      if (body.templateId) {
        const isId = body.templateId.startsWith('tpl_')
        const [template] = await db
          .select()
          .from(templates)
          .where(inOrganization(templates, organizationOf(req), isId ? eq(templates.id, body.templateId) : eq(templates.slug, body.templateId)))
          .limit(1)

        if (!template) throw new NotFoundError('Template', body.templateId)

        const data = body.data ?? {}
        const rendered = await renderTemplate(template.body, data, organizationOf(req))
        html = rendered.html
        text = rendered.text
        subject = body.subject ?? interpolateSubject(template.subject, data)
        templateId = template.id
        templateData = data
      }

      if (!html && !text) {
        throw new ValidationError('Either html, text, or templateId is required')
      }
      if (!subject) {
        throw new ValidationError('Subject is required')
      }

      const to = Array.isArray(body.to) ? body.to : [body.to]
      const id = generateId('email')
      const from = await resolveSender(db, config, organizationOf(req), body.from)
      // Before the day's count is raised: a file that cannot be sent refuses the email
      const files = prepareAttachments(body.attachments)
      await admit(db, organizationOf(req), [...to, ...(body.cc ?? []), ...(body.bcc ?? [])], { count: true })
      const kept = await storeAttachments(db, organizationOf(req), { type: 'email', id }, files)
      const trackOpens = shouldTrackOpens(body.trackOpens, config)

      await db.insert(emails).values({
        organizationId: organizationOf(req),
        id,
        from,
        to,
        cc: body.cc ?? null,
        bcc: body.bcc ?? null,
        subject,
        html,
        text,
        templateId,
        templateData,
        status: 'queued',
        trackOpens,
        tags: body.tags ?? null,
        headers: body.headers ?? null,
        attachments: kept.length > 0 ? kept : null,
        idempotencyKey: (req.headers['idempotency-key'] as string) ?? null,
        scheduledAt: body.scheduledAt ?? null,
      })

      const jobId = generateId('job')
      await db.insert(jobs).values({
        organizationId: organizationOf(req),
        id: jobId,
        type: 'send_email',
        payload: { emailId: id },
        runAt: body.scheduledAt ?? new Date().toISOString(),
      })

      res.status(201).json({
        id,
        status: 'queued',
        from,
        to,
        subject,
        ...(kept.length > 0 ? { attachments: kept } : {}),
      })
    } catch (err) {
      next(err)
    }
  })

  router.post('/batch', async (req, res, next) => {
    try {
      const bodySchema = z.array(sendEmailSchema).min(1).max(100)
      const items = bodySchema.parse(req.body)

      // All of them first, so that a batch is queued whole or not at all
      const filesOf = items.map((item) => prepareAttachments(item.attachments))
      if (filesOf.reduce((sum, files) => sum + files.reduce((size, file) => size + file.size, 0), 0) > ATTACHMENT_LIMITS.totalBytes) {
        throw new ValidationError(`The attachments of a batch may be ${ATTACHMENT_LIMITS.totalBytes / 1024 / 1024} MB together. Send large files one email at a time`, 'attachments_too_large')
      }

      // Then what each of them says. An error in the last one must not come after the first ones are on their way
      const ready = []
      for (const item of items) {
        const to = Array.isArray(item.to) ? item.to : [item.to]
        const id = generateId('email')
        const from = await resolveSender(db, config, organizationOf(req), item.from)

        let subject = item.subject ?? ''
        let html = item.html ?? null
        let text = item.text ?? null
        let templateId = item.templateId ?? null
        let templateData = item.data ?? null

        if (item.templateId) {
          const isId = item.templateId.startsWith('tpl_')
          const [template] = await db
            .select()
            .from(templates)
            .where(inOrganization(templates, organizationOf(req), isId ? eq(templates.id, item.templateId) : eq(templates.slug, item.templateId)))
            .limit(1)

          if (!template) throw new NotFoundError('Template', item.templateId)

          const data = item.data ?? {}
          const rendered = await renderTemplate(template.body, data, organizationOf(req))
          html = rendered.html
          text = rendered.text
          subject = item.subject ?? interpolateSubject(template.subject, data)
          templateId = template.id
          templateData = data
        }

        if (!html && !text) throw new ValidationError('Either html, text, or templateId is required')
        if (!subject) throw new ValidationError('Subject is required')

        ready.push({ id, from, to, subject, html, text, templateId, templateData })
      }
      for (const item of items) {
        await admit(db, organizationOf(req), [...[item.to].flat(), ...(item.cc ?? []), ...(item.bcc ?? [])], { count: true })
      }

      const results = []
      for (const [at, item] of items.entries()) {
        const { id, from, to, subject, html, text, templateId, templateData } = ready[at]
        const trackOpens = shouldTrackOpens(item.trackOpens, config)
        const kept = await storeAttachments(db, organizationOf(req), { type: 'email', id }, filesOf[at])

        await db.insert(emails).values({
          organizationId: organizationOf(req),
          id,
          from,
          to,
          cc: item.cc ?? null,
          bcc: item.bcc ?? null,
          subject,
          html,
          text,
          templateId,
          templateData,
          status: 'queued',
          trackOpens,
          tags: item.tags ?? null,
          headers: item.headers ?? null,
          attachments: kept.length > 0 ? kept : null,
          scheduledAt: item.scheduledAt ?? null,
        })

        await db.insert(jobs).values({
          organizationId: organizationOf(req),
          id: generateId('job'),
          type: 'send_email',
          payload: { emailId: id },
          runAt: item.scheduledAt ?? new Date().toISOString(),
        })

        results.push({ id, status: 'queued', from, to, subject })
      }

      res.status(201).json(results)
    } catch (err) {
      next(err)
    }
  })

  router.get('/:id/attachments/:attachmentId', async (req, res, next) => {
    try {
      const file = await emailFile(db, organizationOf(req), req.params.id, req.params.attachmentId)
      res.set(downloadHeaders(file)).end(file.content)
    } catch (err) {
      next(err)
    }
  })

  router.get('/:id', async (req, res, next) => {
    try {
      const [email] = await db
        .select()
        .from(emails)
        .where(inOrganization(emails, organizationOf(req), eq(emails.id, req.params.id)))
        .limit(1)

      if (!email) throw new NotFoundError('Email', req.params.id)
      res.json(email)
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
      if (cursor) conditions.push(lt(emails.createdAt, cursor))
      if (status) {
        const validStatuses = ['queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'failed'] as const
        if (!validStatuses.includes(status as any)) {
          throw new ValidationError(`Invalid status: ${status}`)
        }
        conditions.push(eq(emails.status, status as any))
      }

      const data = await db
        .select()
        .from(emails)
        .where(inOrganization(emails, organizationOf(req), ...conditions))
        .orderBy(desc(emails.createdAt))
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

  router.post('/:id/cancel', async (req, res, next) => {
    try {
      const [email] = await db
        .select()
        .from(emails)
        .where(inOrganization(emails, organizationOf(req), eq(emails.id, req.params.id)))
        .limit(1)

      if (!email) throw new NotFoundError('Email', req.params.id)
      if (email.status !== 'queued') {
        throw new ValidationError(`Cannot cancel email with status '${email.status}'`)
      }

      await db.update(emails).set({ status: 'failed' }).where(inOrganization(emails, organizationOf(req), eq(emails.id, email.id)))

      res.json({ ...email, status: 'failed' })
    } catch (err) {
      next(err)
    }
  })

  return router
}
