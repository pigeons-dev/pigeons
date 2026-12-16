import { eq } from 'drizzle-orm'
import { campaigns, contacts, emails, templates, jobs } from '../../db/schema.js'
import { sendEmail } from '../../services/email-sender.js'
import { injectTrackingPixel } from '../../services/open-tracking.js'
import { generateId } from '../../utils/id.js'
import type { DB } from '../../db/index.js'
import { fillPlaceholders, renderTemplate } from '../../services/template-renderer.js'
import { unsubscribeHeaders, unsubscribeUrl } from '../../services/unsubscribe.js'
import type { Config } from '../../config.js'

const BATCH_SIZE = 10

export async function handleSendCampaign(
  db: DB,
  config: Config,
  payload: Record<string, unknown>,
): Promise<void> {
  const campaignId = payload.campaignId as string
  const contactIds = payload.contactIds as string[]
  if (!campaignId) throw new Error('Missing campaignId in job payload')

  const [campaign] = await db.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1)
  if (!campaign) throw new Error(`Campaign ${campaignId} not found`)

  if (campaign.status === 'cancelled' || campaign.status === 'paused') return

  let template: { subject: string; body: string } | null = null
  if (campaign.templateId) {
    const [tpl] = await db.select().from(templates).where(eq(templates.id, campaign.templateId)).limit(1)
    if (!tpl) throw new Error(`Template ${campaign.templateId} not found`)
    template = tpl
  }

  // The body is rendered once for the campaign. Each contact's unsubscribe link is filled in afterwards, so it
  // stays as a placeholder here.
  const data = (campaign.templateData as Record<string, unknown> | null) ?? {}
  const body = template
    ? (await renderTemplate(template.body, { ...data, unsubscribeUrl: '{{unsubscribeUrl}}' })).html
    : ''

  const subject = campaign.subject ?? template?.subject ?? 'No subject'
  const fromEmail = campaign.fromEmail ?? config.fromEmail
  const from = campaign.fromName ? `${campaign.fromName} <${fromEmail}>` : fromEmail
  const stats = { ...campaign.stats }

  for (let i = 0; i < contactIds.length; i += BATCH_SIZE) {
    const [fresh] = await db.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1)
    if (fresh?.status === 'cancelled' || fresh?.status === 'paused') return

    const batch = contactIds.slice(i, i + BATCH_SIZE)
    const batchContacts = await Promise.all(
      batch.map(async (id) => {
        const [c] = await db.select().from(contacts).where(eq(contacts.id, id)).limit(1)
        return c
      }),
    )

    for (const contact of batchContacts) {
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

      const emailId = generateId('email')
      let html = body
      const subjectLine = fillPlaceholders(subject, data)

      // Each contact gets their own unsubscribe link, for the header and for {{unsubscribeUrl}} in the template
      const unsubscribeLink = await unsubscribeUrl(db, config, contact, campaign.topicId)
      html = html.split('{{unsubscribeUrl}}').join(unsubscribeLink ?? '')

      try {
        const trackOpens = config.openTracking
        let htmlToSend = html
        if (trackOpens && htmlToSend) {
          htmlToSend = injectTrackingPixel(htmlToSend, emailId, config)
        }

        await db.insert(emails).values({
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

        await db.update(emails).set({ status: 'sent', sesMessageId: result.messageId }).where(eq(emails.id, emailId))
        stats.sent++
      } catch {
        await db.update(emails).set({ status: 'failed' }).where(eq(emails.id, emailId))
        stats.failed++
      }

      await db.update(campaigns).set({ stats }).where(eq(campaigns.id, campaignId))
    }
  }

  await db.update(campaigns).set({
    status: 'sent',
    completedAt: new Date().toISOString(),
    stats,
  }).where(eq(campaigns.id, campaignId))
}
