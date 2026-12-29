import { eq, inArray, sql } from 'drizzle-orm'
import { emails, contacts } from '../../db/schema.js'
import { inOrganization } from '../../db/scope.js'
import { requireOwnDomain } from '../../services/domain-policy.js'
import { admit } from '../../services/sending.js'
import { loadAttachments } from '../../services/attachments.js'
import { AppError } from '../../utils/errors.js'
import { sendEmail } from '../../services/email-sender.js'
import { injectTrackingPixel } from '../../services/open-tracking.js'
import { fireWebhooks } from '../../services/webhook-service.js'
import type { DB } from '../../db/index.js'
import type { Config } from '../../config.js'

export async function handleSendEmail(
  db: DB,
  config: Config,
  payload: Record<string, unknown>,
): Promise<void> {
  const emailId = payload.emailId as string
  if (!emailId) throw new Error('Missing emailId in job payload')

  // cross-organization: the job names the email, and everything after this stays in its organization
  const [email] = await db.select().from(emails).where(eq(emails.id, emailId)).limit(1)

  if (!email) throw new Error(`Email ${emailId} not found`)
  if (email.status !== 'queued' && email.status !== 'sending') {
    return
  }
  const { organizationId } = email

  // The domain may have been removed since the email was queued. Trying again would not help, so it fails now.
  try {
    await requireOwnDomain(db, config, organizationId, email.from)
  } catch (err) {
    await db.update(emails).set({ status: 'failed' }).where(inOrganization(emails, organizationId, eq(emails.id, emailId)))
    await fireWebhooks(db, organizationId, 'email.failed', { email_id: emailId, reason: 'domain_not_registered' })
    throw err
  }

  const fail = async (reason: string) => {
    await db.update(emails).set({ status: 'failed' }).where(inOrganization(emails, organizationId, eq(emails.id, emailId)))
    await fireWebhooks(db, organizationId, 'email.failed', { email_id: emailId, reason })
  }
  // The day's limit was counted when the email was accepted. Since then an address may have bounced, or the
  // organization may have been paused
  let admitted: Set<string>
  try {
    const everyone = [...(email.to as string[]), ...((email.cc as string[] | null) ?? []), ...((email.bcc as string[] | null) ?? [])]
    admitted = new Set(await admit(db, organizationId, everyone, { skipSuppressed: true }))
  } catch (err) {
    if (!(err instanceof AppError)) throw err
    await fail(err.code === 'recipient_suppressed' ? 'suppressed' : err.code)
    return
  }
  const stillWanted = (addresses: string[] | null) => (addresses ?? []).filter((address) => admitted.has(address.trim().toLowerCase()))

  const recipients = stillWanted(email.to as string[])
  if (recipients.length === 0) {
    await fail('suppressed')
    return
  }
  const knownContacts = await db
    .select({ email: contacts.email, unsubscribed: contacts.unsubscribed })
    .from(contacts)
    // A contact is stored the way it was typed. Whoever unsubscribed did so for the mailbox, not for one spelling of it
    .where(inOrganization(contacts, organizationId, inArray(sql`lower(${contacts.email})`, [...admitted])))

  const unsubEmails = new Set(
    knownContacts.filter((c) => c.unsubscribed).map((c) => c.email.toLowerCase()),
  )
  const filteredTo = recipients.filter((e) => !unsubEmails.has(e.toLowerCase()))

  if (filteredTo.length === 0) {
    await db.update(emails).set({ status: 'failed' }).where(inOrganization(emails, organizationId, eq(emails.id, emailId)))
    await fireWebhooks(db, organizationId, 'email.failed', { email_id: emailId, reason: 'unsubscribed' })
    return
  }

  await db.update(emails).set({ status: 'sending' }).where(inOrganization(emails, organizationId, eq(emails.id, emailId)))

  const headers: Record<string, string> = {
    ...((email.headers as Record<string, string>) ?? {}),
    'List-Unsubscribe': `<mailto:unsubscribe@${email.from.split('@')[1]}?subject=unsubscribe>`,
  }

  let html = email.html ?? undefined
  if (html && email.trackOpens) {
    html = injectTrackingPixel(html, email.id, config)
  }

  let files: Awaited<ReturnType<typeof loadAttachments>> = []
  try {
    if (email.attachments?.length) files = await loadAttachments(db, organizationId, { type: 'email', id: emailId })
  } catch (err) {
    if (!(err instanceof AppError)) throw err
    await fail(err.code)
    return
  }

  const result = await sendEmail(config, {
    from: email.from,
    to: filteredTo,
    // A copy is mail to that person as well
    cc: stillWanted(email.cc as string[] | null).filter((e) => !unsubEmails.has(e.toLowerCase())),
    bcc: stillWanted(email.bcc as string[] | null).filter((e) => !unsubEmails.has(e.toLowerCase())),
    subject: email.subject,
    html,
    text: email.text ?? undefined,
    headers,
    attachments: files,
  })

  await db
    .update(emails)
    .set({ status: 'sent', sesMessageId: result.messageId })
    .where(inOrganization(emails, organizationId, eq(emails.id, emailId)))
  await fireWebhooks(db, organizationId, 'email.sent', { email_id: emailId })
}
