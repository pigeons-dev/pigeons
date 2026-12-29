import { eq, inArray, notInArray, sql } from 'drizzle-orm'
import { campaigns, contacts, emails, templates } from '../../db/schema.js'
import { inOrganization } from '../../db/scope.js'
import { resolveSender } from '../../services/domain-policy.js'
import { admit, isSendingStop } from '../../services/sending.js'
import { AppError } from '../../utils/errors.js'
import { sendEmail } from '../../services/email-sender.js'
import { formatSender } from '../../utils/address.js'
import { injectTrackingPixel } from '../../services/open-tracking.js'
import { generateId } from '../../utils/id.js'
import { fireWebhooks } from '../../services/webhook-service.js'
import { StoppedError } from '../stopped.js'
import type { DB } from '../../db/index.js'
import { renderForContact, renderTemplate } from '../../services/template-renderer.js'
import { unsubscribeHeaders, unsubscribeUrl } from '../../services/unsubscribe.js'
import type { Config } from '../../config.js'

const BATCH_SIZE = 10

export async function handleSendCampaign(
  db: DB,
  config: Config,
  payload: Record<string, unknown>,
  stopped: () => boolean = () => false,
): Promise<void> {
  const campaignId = payload.campaignId as string
  let contactIds = payload.contactIds as string[]
  if (!campaignId) throw new Error('Missing campaignId in job payload')

  // cross-organization: the job names the campaign, and everything after this stays in its organization
  const [campaign] = await db.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1)
  if (!campaign) throw new Error(`Campaign ${campaignId} not found`)

  if (campaign.status === 'cancelled' || campaign.status === 'paused') return
  const { organizationId } = campaign
  if (campaign.status === 'scheduled') {
    await fireWebhooks(db, organizationId, 'campaign.sent', { campaign_id: campaignId, total: contactIds.length })
  }

  let template: { subject: string; body: string } | null = null
  if (campaign.templateId) {
    const [tpl] = await db.select().from(templates).where(inOrganization(templates, organizationId, eq(templates.id, campaign.templateId))).limit(1)
    if (!tpl) throw new Error(`Template ${campaign.templateId} not found`)
    template = tpl
  }

  // Render once before sending anything, so a broken template stops the campaign instead of failing per contact
  const data = (campaign.templateData as Record<string, unknown> | null) ?? {}
  if (template) await renderTemplate(template.body, data, organizationId)

  const subject = campaign.subject ?? template?.subject ?? 'No subject'
  const fromEmail = await resolveSender(db, config, organizationId, campaign.fromEmail)
  const from = formatSender(campaign.fromName, fromEmail)
  const stats = { ...campaign.stats }

  // A restart may have cut this short. Everyone up to the last person written to has had their turn
  const addresses = db
    .select({ to: sql<string>`json_extract(${emails.to}, '$[0]')` })
    .from(emails)
    .where(inOrganization(emails, organizationId, sql`json_extract(${emails.tags}, '$[0]') = 'campaign'`, sql`json_extract(${emails.tags}, '$[1]') = ${campaignId}`))
  const written = await db.select({ id: contacts.id }).from(contacts).where(inOrganization(contacts, organizationId, inArray(contacts.email, addresses)))
  if (written.length > 0) {
    const had = new Set(written.map(({ id }) => id))
    const last = contactIds.reduce((found, id, at) => (had.has(id) ? at : found), -1)
    contactIds = contactIds.slice(last + 1)
  }

  for (let i = 0; i < contactIds.length; i += BATCH_SIZE) {
    const [fresh] = await db.select().from(campaigns).where(inOrganization(campaigns, organizationId, eq(campaigns.id, campaignId))).limit(1)
    if (fresh?.status === 'cancelled' || fresh?.status === 'paused') return

    const batch = contactIds.slice(i, i + BATCH_SIZE)
    const batchContacts = await Promise.all(
      batch.map(async (id) => {
        const [c] = await db.select().from(contacts).where(inOrganization(contacts, organizationId, eq(contacts.id, id))).limit(1)
        return c
      }),
    )

    for (const contact of batchContacts) {
      if (stopped()) throw new StoppedError()
      if (!contact || contact.unsubscribed || contact.bounced || contact.complained) {
        stats.failed++
        continue
      }

      if (campaign.topicId) {
        const unsubs = (contact.unsubscribedTopics ?? []) as string[]
        if (unsubs.includes(campaign.topicId)) {
          stats.failed++
          continue
        }
      }

      try {
        await admit(db, organizationId, [contact.email], { count: true })
      } catch (err) {
        if (!(err instanceof AppError)) throw err
        if (isSendingStop(err)) {
          // The rest waits. Resuming the campaign continues with whoever has not got it yet
          await db.update(campaigns).set({ status: 'paused', stats }).where(inOrganization(campaigns, organizationId, eq(campaigns.id, campaignId)))
          await fireWebhooks(db, organizationId, 'campaign.paused', { campaign_id: campaignId, reason: err.code, stats })
          return
        }
        stats.failed++
        continue
      }

      const emailId = generateId('email')

      try {
        // Each contact gets their own unsubscribe link and their own fields (firstName and so on) in the template
        const unsubscribeLink = await unsubscribeUrl(db, config, contact, campaign.topicId)
        const { subject: subjectLine, html } = await renderForContact(
          { subject, body: template?.body ?? null },
          data,
          contact,
          unsubscribeLink,
          organizationId,
        )

        const trackOpens = config.openTracking
        let htmlToSend = html
        if (trackOpens && htmlToSend) {
          htmlToSend = injectTrackingPixel(htmlToSend, emailId, config)
        }

        await db.insert(emails).values({
          organizationId,
          id: emailId,
          from: fromEmail,
          to: [contact.email],
          subject: subjectLine,
          html,
          status: 'sending',
          trackOpens,
          tags: ['campaign', campaignId],
        })

        const result = await sendEmail(config, {
          from,
          to: [contact.email],
          subject: subjectLine,
          html: htmlToSend,
          headers: unsubscribeHeaders(unsubscribeLink, fromEmail, campaign.topicId),
        })

        await db.update(emails).set({ status: 'sent', sesMessageId: result.messageId }).where(inOrganization(emails, organizationId, eq(emails.id, emailId)))
        stats.sent++
        await fireWebhooks(db, organizationId, 'email.sent', { email_id: emailId, campaign_id: campaignId })
      } catch {
        await db.update(emails).set({ status: 'failed' }).where(inOrganization(emails, organizationId, eq(emails.id, emailId)))
        stats.failed++
        await fireWebhooks(db, organizationId, 'email.failed', { email_id: emailId, campaign_id: campaignId })
      }

      await db.update(campaigns).set({ stats }).where(inOrganization(campaigns, organizationId, eq(campaigns.id, campaignId)))
    }
  }

  // Unless it was canceled or paused while the last of them were written to
  const finished = await db
    .update(campaigns)
    .set({ status: 'sent', completedAt: new Date().toISOString(), stats })
    .where(inOrganization(campaigns, organizationId, eq(campaigns.id, campaignId), notInArray(campaigns.status, ['cancelled', 'paused'])))
    .returning({ id: campaigns.id })
  if (finished.length === 0) return
  await fireWebhooks(db, organizationId, 'campaign.completed', { campaign_id: campaignId, stats })
}
