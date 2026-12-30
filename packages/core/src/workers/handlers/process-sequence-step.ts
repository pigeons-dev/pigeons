import { eq, gte, sql } from 'drizzle-orm'
import {
  sequenceEnrollments,
  sequenceSteps,
  sequences,
  contacts,
  emails,
  jobs,
} from '../../db/schema.js'
import { inOrganization } from '../../db/scope.js'
import { resolveSender } from '../../services/domain-policy.js'
import { admit, isSendingStop, suppressedAmong } from '../../services/sending.js'
import { sendEmail } from '../../services/email-sender.js'
import { injectTrackingPixel } from '../../services/open-tracking.js'
import { generateId } from '../../utils/id.js'
import { fireWebhooks } from '../../services/webhook-service.js'
import type { DB } from '../../db/index.js'
import { renderForContact } from '../../services/template-renderer.js'
import { findTemplate } from '../../services/templates.js'
import { AppError, ValidationError } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import { unsubscribeHeaders, unsubscribeUrl } from '../../services/unsubscribe.js'
import type { Config } from '../../config.js'

function parseDuration(duration: string): number {
  const match = duration.match(/^(\d+)(s|m|h|d)$/)
  if (!match) return 0
  const n = parseInt(match[1])
  switch (match[2]) {
    case 's': return n * 1000
    case 'm': return n * 60_000
    case 'h': return n * 3_600_000
    case 'd': return n * 86_400_000
    default: return 0
  }
}

export async function handleProcessSequenceStep(
  db: DB,
  config: Config,
  payload: Record<string, unknown>,
): Promise<void> {
  const enrollmentId = payload.enrollmentId as string
  const stepId = payload.stepId as string
  if (!enrollmentId || !stepId) throw new Error('Missing enrollmentId or stepId')

  const [enrollment] = await db
    .select()
    .from(sequenceEnrollments)
    // cross-organization: the job names the enrollment, and everything after this stays in its organization
    .where(eq(sequenceEnrollments.id, enrollmentId))
    .limit(1)

  if (!enrollment || enrollment.status !== 'active') return
  const { organizationId } = enrollment

  const [sequence] = await db
    .select()
    .from(sequences)
    .where(inOrganization(sequences, organizationId, eq(sequences.id, enrollment.sequenceId)))
    .limit(1)

  if (!sequence || sequence.status !== 'active') return

  const [step] = await db
    .select()
    .from(sequenceSteps)
    .where(inOrganization(sequenceSteps, organizationId, eq(sequenceSteps.id, stepId)))
    .limit(1)

  if (!step) {
    await db.update(sequenceEnrollments).set({ status: 'failed' }).where(inOrganization(sequenceEnrollments, organizationId, eq(sequenceEnrollments.id, enrollmentId)))
    return
  }

  const [contact] = await db
    .select()
    .from(contacts)
    .where(inOrganization(contacts, organizationId, eq(contacts.id, enrollment.contactId)))
    .limit(1)

  const suppressed = contact ? (await suppressedAmong(db, organizationId, [contact.email])).length > 0 : false
  if (!contact || contact.unsubscribed || contact.bounced || contact.complained || suppressed) {
    await db.update(sequenceEnrollments).set({ status: 'exited' }).where(inOrganization(sequenceEnrollments, organizationId, eq(sequenceEnrollments.id, enrollmentId)))
    const seqStats = sequence.stats
    await db.update(sequences).set({
      stats: { ...seqStats, active: seqStats.active - 1, exited: seqStats.exited + 1 },
    }).where(inOrganization(sequences, organizationId, eq(sequences.id, sequence.id)))
    return
  }

  if (step.topicId) {
    const unsubs = (contact.unsubscribedTopics ?? []) as string[]
    if (unsubs.includes(step.topicId)) {
      await db.update(sequenceEnrollments).set({ status: 'exited' }).where(inOrganization(sequenceEnrollments, organizationId, eq(sequenceEnrollments.id, enrollmentId)))
      const seqStats = sequence.stats
      await db.update(sequences).set({
        stats: { ...seqStats, active: seqStats.active - 1, exited: seqStats.exited + 1 },
      }).where(inOrganization(sequences, organizationId, eq(sequences.id, sequence.id)))
      return
    }
  }

  // After a restart the step is run again. Whoever was written to for it already only moves on to the next one
  const [before] =
    step.type === 'email'
      ? await db
          .select({ id: emails.id })
          .from(emails)
          .where(
            inOrganization(emails, organizationId, gte(emails.createdAt, enrollment.enrolledAt), sql`json_extract(${emails.to}, '$[0]') = ${contact.email}`,
              sql`json_extract(${emails.tags}, '$[0]') = 'sequence'`, sql`json_extract(${emails.tags}, '$[2]') = ${step.id}`),
          )
          .limit(1)
      : []

  if (step.type === 'email' && !before) {
    const data = (step.templateData as Record<string, unknown> | null) ?? {}

    let template: { subject: string; body: string }
    try {
      if (!step.templateId) throw new ValidationError('This step has no template, so its email would be empty')
      template = await findTemplate(db, organizationId, step.templateId)
    } catch (err) {
      if (!(err instanceof AppError)) throw err
      // Deleted since the sequence was started. Everyone keeps their place, and starting it again says what is wrong
      await db.update(sequences).set({ status: 'paused' }).where(inOrganization(sequences, organizationId, eq(sequences.id, sequence.id)))
      logError(`Sequence ${sequence.id} was paused`, err)
      return
    }

    // The contact's own unsubscribe link and fields (firstName and so on) are available in the template
    const unsubscribeLink = await unsubscribeUrl(db, config, contact, step.topicId)
    const { subject, html } = await renderForContact(
      { subject: step.subject ?? template.subject, body: template.body },
      data,
      contact,
      unsubscribeLink,
      organizationId,
    )

    try {
      await admit(db, organizationId, [contact.email], { count: true })
    } catch (err) {
      if (!isSendingStop(err)) throw err
      // Paused, or the day is full: the step is tried again in an hour, and the contact stays in the sequence
      await db.insert(jobs).values({
        organizationId, id: generateId('job'), type: 'process_sequence_step', payload: { enrollmentId, stepId }, runAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      })
      return
    }

    const from = await resolveSender(db, config, organizationId)
    const emailId = generateId('email')
    const trackOpens = config.openTracking
    let htmlToSend = html
    if (trackOpens && htmlToSend) {
      htmlToSend = injectTrackingPixel(htmlToSend, emailId, config)
    }

    await db.insert(emails).values({
      organizationId,
      id: emailId,
      from,
      to: [contact.email],
      subject,
      html,
      status: 'sending',
      trackOpens,
      tags: ['sequence', sequence.id, step.id],
    })

    try {
      const result = await sendEmail(config, {
        from,
        to: [contact.email],
        subject,
        html: htmlToSend,
        headers: unsubscribeHeaders(unsubscribeLink, from, step.topicId),
      })
      await db.update(emails).set({ status: 'sent', sesMessageId: result.messageId }).where(inOrganization(emails, organizationId, eq(emails.id, emailId)))

      const stepStats = step.stats
      await db.update(sequenceSteps).set({
        stats: { ...stepStats, sent: stepStats.sent + 1 },
      }).where(inOrganization(sequenceSteps, organizationId, eq(sequenceSteps.id, step.id)))
      const event = { email_id: emailId, sequence_id: sequence.id, step_id: step.id, contact_id: contact.id }
      await fireWebhooks(db, organizationId, 'email.sent', event)
      await fireWebhooks(db, organizationId, 'sequence.step.sent', event)
    } catch {
      await db.update(emails).set({ status: 'failed' }).where(inOrganization(emails, organizationId, eq(emails.id, emailId)))
      await fireWebhooks(db, organizationId, 'email.failed', { email_id: emailId, sequence_id: sequence.id, step_id: step.id })
    }
  }

  if (step.type === 'delay') {
    // Delay steps schedule the next step with a delay offset  - handled below
  }

  if (step.type === 'condition') {
    const condition = step.condition as Record<string, unknown> | null
    if (condition) {
      const match = Object.entries(condition).every(([key, val]) => {
        if (key === 'tags') return (contact.tags ?? []).includes(val as string)
        return (contact.properties ?? {})[key] === val
      })
      if (!match) {
        await db.update(sequenceEnrollments).set({ status: 'exited' }).where(inOrganization(sequenceEnrollments, organizationId, eq(sequenceEnrollments.id, enrollmentId)))
        const seqStats = sequence.stats
        await db.update(sequences).set({
          stats: { ...seqStats, active: seqStats.active - 1, exited: seqStats.exited + 1 },
        }).where(inOrganization(sequences, organizationId, eq(sequences.id, sequence.id)))
        return
      }
    }
  }

  const allSteps = await db
    .select()
    .from(sequenceSteps)
    .where(inOrganization(sequenceSteps, organizationId, eq(sequenceSteps.sequenceId, sequence.id)))
    .orderBy(sequenceSteps.position)

  const currentIdx = allSteps.findIndex((s) => s.id === step.id)
  const nextStep = allSteps[currentIdx + 1]

  if (!nextStep) {
    await db.update(sequenceEnrollments).set({
      status: 'completed',
      completedAt: new Date().toISOString(),
    }).where(inOrganization(sequenceEnrollments, organizationId, eq(sequenceEnrollments.id, enrollmentId)))

    const seqStats = sequence.stats
    await db.update(sequences).set({
      stats: { ...seqStats, active: seqStats.active - 1, completed: seqStats.completed + 1 },
    }).where(inOrganization(sequences, organizationId, eq(sequences.id, sequence.id)))
    return
  }

  await db.update(sequenceEnrollments).set({ currentStepId: nextStep.id }).where(inOrganization(sequenceEnrollments, organizationId, eq(sequenceEnrollments.id, enrollmentId)))

  const delay = step.type === 'delay' && step.delayDuration
    ? parseDuration(step.delayDuration)
    : 0

  await db.insert(jobs).values({
    organizationId,
    id: generateId('job'),
    type: 'process_sequence_step',
    payload: { enrollmentId, stepId: nextStep.id },
    runAt: new Date(Date.now() + delay).toISOString(),
  })
}
