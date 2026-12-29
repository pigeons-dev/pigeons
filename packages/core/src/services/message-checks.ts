/** Header values by lower-case name, as stored with a message. */
type Headers = Record<string, string | undefined>

/** Whether a program sent this: an out-of-office reply, a bounce or a mailing list (RFC 3834 and common practice). */
export function isAutomatic(headers: Headers, from: string): boolean {
  const submitted = headers['auto-submitted']?.trim().toLowerCase()
  if (submitted && !submitted.startsWith('no')) return true
  if (/^(bulk|list|junk|auto_reply)$/i.test(headers['precedence']?.trim() ?? '')) return true
  if (headers['list-id'] || headers['x-autoreply'] || headers['x-autorespond']) return true
  return /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply)@/i.test(from)
}

// Characters that take no space on screen. A model reads them, a person does not. Joiners inside emoji and in
// scripts that need them are normal, so only runs of them count; Unicode tags have no normal use in email.
const TAG_CHARACTERS = /[\u{E0001}\u{E0020}-\u{E007F}]/u
const INVISIBLE_RUN = /[\u200B\u200C\u2060-\u2064\uFEFF\u00AD]{4,}/

/** Styles that hide text in an HTML email. Preheader text uses them too, so short hidden text is not reported. */
const HIDING_STYLE =
  /display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?![.\d])|opacity\s*:\s*0(?![.\d])|max-height\s*:\s*0(?![.\d])|mso-hide\s*:\s*all/i
const HIDDEN_TEXT_LENGTH = 200

function hasHiddenText(html: string): boolean {
  for (const match of html.matchAll(/<(\w+)[^>]*\sstyle\s*=\s*("[^"]*"|'[^']*')[^>]*>/gi)) {
    if (!HIDING_STYLE.test(match[2])) continue
    const start = match.index + match[0].length
    const end = html.toLowerCase().indexOf(`</${match[1].toLowerCase()}`, start)
    const text = html
      .slice(start, end === -1 ? start + 5000 : end)
      .replace(/<[^>]*>/g, ' ')
      .replace(/&(?:nbsp|zwnj|shy|#\d+|#x[\da-f]+);|[\s\u200B-\u200F\u2060-\u2064\uFEFF\u00AD\u034F]+/gi, ' ')
      .trim()
    if (text.length > HIDDEN_TEXT_LENGTH) return true
  }
  return false
}

/** Things worth knowing before acting on a message. They inform and never block, because each has honest causes. */
export function warningsFor(message: {
  html: string | null
  text: string | null
  subject: string | null
  from: string
  replyTo: string[]
  senderCheckFailed: boolean
}): string[] {
  const warnings: string[] = []
  const content = `${message.subject ?? ''}\n${message.text ?? ''}\n${message.html ?? ''}`
  if (message.senderCheckFailed) warnings.push('sender_check_failed')
  if (message.html && hasHiddenText(message.html)) warnings.push('hidden_text')
  if (TAG_CHARACTERS.test(content.replace(/\u{1F3F4}[\u{E0020}-\u{E007F}]+/gu, '')) || INVISIBLE_RUN.test(content)) {
    warnings.push('invisible_characters')
  }
  const domain = (address: string) => address.slice(address.lastIndexOf('@') + 1).toLowerCase()
  if (message.replyTo.some((address) => domain(address) !== domain(message.from))) warnings.push('reply_to_differs')
  return warnings
}
