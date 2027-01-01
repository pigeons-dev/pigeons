import { z } from 'zod'

/** A subject is a header: one line. A line break in it could add lines to whatever shows it, such as the email to an approver */
export const subjectLine = z.string().min(1).max(998).regex(/^[^\r\n\u2028\u2029]*$/, 'A subject is one line')

/** SES takes 50 recipients in one message */
export const MAX_RECIPIENTS = 50
export const addresses = z.array(z.string().email()).max(MAX_RECIPIENTS)
export const oneOrMoreAddresses = z.union([z.string().email(), addresses.min(1)])

/** Text from an agent or a stranger as one short line, for places that list many of them. */
export const oneLine = (text: string, length = 200) => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > length ? `${line.slice(0, length)}...` : line
}

/** Files to send along. What a name and a type may be, and how large they may be together, is checked where they are decoded */
export const attachmentInputs = z
  .array(z.object({ filename: z.string(), contentType: z.string().optional(), content: z.string() }))
  // The limit is ATTACHMENT_LIMITS, which is refused with a code of its own. This only bounds the work before it
  .max(100, 'A message takes at most 10 attachments')
