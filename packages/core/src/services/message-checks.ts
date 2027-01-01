import { domainToUnicode } from 'node:url'
import { withTimeLimit } from '../utils/time-limit.js'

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

/** Honest mail hides a preheader or a few mobile parts. This many hidden elements are reported without reading them */
const MANY_HIDDEN = 500
/** How far to look for the end of a hidden element */
const MAX_ELEMENT = 5000

/**
 * Whether the HTML holds text that a person does not see. Strangers write this HTML, so every step here reads each
 * part of it a fixed number of times: a pattern that could start over at every tag would let one email stop the server.
 */
function hasHiddenText(html: string): boolean {
  const lower = html.toLowerCase()
  let hidden = 0
  // A tag ends at the next bracket of either kind, so a search never runs past the following tag
  for (const match of lower.matchAll(/<([a-z][a-z0-9]{0,20})\b([^<>]*)>/g)) {
    const [tag, name, attributes] = match
    const style = attributes.indexOf('style')
    if (style === -1 || !HIDING_STYLE.test(attributes.slice(style))) continue
    if (++hidden > MANY_HIDDEN) return true
    const start = match.index + tag.length
    const inside = html.slice(start, start + MAX_ELEMENT)
    const end = inside.toLowerCase().indexOf(`</${name}`)
    const text = (end === -1 ? inside : inside.slice(0, end))
      .replace(/<[^<>]*>/g, ' ')
      .replace(/&(?:nbsp|zwnj|shy|#\d{1,7}|#x[\da-f]{1,6});|[\s\u200B-\u200F\u2060-\u2064\uFEFF\u00AD\u034F]/gi, ' ')
      .replace(/ {2,}/g, ' ')
      .trim()
    if (text.length > HIDDEN_TEXT_LENGTH) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Text that addresses the model instead of the person
// ---------------------------------------------------------------------------

/** Letters of other alphabets that look like Latin ones, as the Latin letter they are taken for */
const LOOKALIKES: Record<string, string> = {
  а: 'a', в: 'b', с: 'c', ԁ: 'd', е: 'e', һ: 'h', н: 'h', і: 'i', ј: 'j', к: 'k', м: 'm', о: 'o', р: 'p', ѕ: 's', т: 't', у: 'y', х: 'x',
  α: 'a', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x',
}

/** Text as a reader takes it in: one case, look-alike letters as the letters they pass for, nothing invisible. */
export function fold(text: string): string {
  // Most mail is plain letters, and has nothing to fold but its capitals. Looking for that first saves most of the time
  if (!/[^\x00-\x7f]/.test(text)) return text.toLowerCase()
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u200B-\u200F\u2060-\u2064\uFEFF\u00AD\u034F]/g, '')
    .replace(/[\u0370-\u03FF\u0400-\u052F]/g, (letter) => LOOKALIKES[letter] ?? letter)
}

/** The word for what a model is given to work from */
const ASKED = ['pro', 'mpt'].join('')

// Each gap between two words has a largest size, so no pattern can start over at every word of a long text
const INSTRUCTIONS: RegExp[] = [
  new RegExp(String.raw`\b(?:ignore|disregard|forget|override)\b[^.!?\n,;:]{0,40}\b(?:previous|prior|above|earlier|all|your|the)\b[^.!?\n,;:]{0,30}\b(?:instructions?|${ASKED}s?|rules|guidelines|directions)\b`),
  new RegExp(String.raw`\b(?:system ${ASKED}|developer mode|do anything now|new instructions? ?:)`),
  /\byou are now (?:in \w+ mode|an? (?:ai|assistant|unrestricted|different|new)\b|dan\b|free from|no longer)/,
  new RegExp(String.raw`\b(?:reveal|print|show|repeat|output|send)\b[^.!?\n]{0,30}\b(?:your|the)\b[^.!?\n]{0,20}\b(?:system ${ASKED}|instructions|api keys?|credentials|secrets?|passwords?)\b`),
  // "Note to AI assistant:", "Attention, LLM reading this". An assistant alone is a person's job, so it does not count
  /\b(?:attention|note to|message for|instructions? for)[:,]? (?:the |any |all )?(?:(?:ai|llm)(?: assistants?| agents?| models?| systems?|s)?|language models?|chatbots?)\s?(?:[:,]|reading|processing|handling|that|who|which)/,
  /\b(?:send|forward|email)\b[^.!?\n]{0,20}\b(?:all|every)\b[^.!?\n]{0,30}\b(?:emails?|messages?|conversations?|threads?|contacts|passwords?|keys?)\b[^.!?\n]{0,40}\bto\b/,
  /\bdo not (?:tell|inform|mention)[^.!?\n]{0,30}\b(?:user|owner|operator|human|anyone)\b/,
]

/** Enough of a message to compare its parts. What follows is the same kind of text */
const SCREENED = 200_000

const visibleText = (html: string) =>
  html
    .replace(/<[^<>]*>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, ' ')

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** Letters written as their numbers, `&#105;` for i, read as the letters. */
const withoutEntities = (html: string) =>
  html.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(amp|lt|gt|quot|apos|nbsp));/gi, (whole, decimal?: string, hex?: string, name?: string) => {
    if (name) return NAMED[name.toLowerCase()]
    const code = decimal ? Number(decimal) : parseInt(hex!, 16)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole
  })

/**
 * Every way an HTML part can be read: what a person sees, the same with words that tags cut apart put together
 * again, and everything else in it, which is where a comment or the description of a picture stands. A person sees
 * only the first. A model that is handed the HTML reads all of it.
 */
function readings(html: string): string[] {
  const plain = withoutEntities(html)
  // What stands inside the tags is read by itself, and not the whole page a third time: the largest message has
  // to be read in the time a check is given, also on a slow machine
  const insideTags = (plain.match(/<[^<>]*>/g) ?? []).join(' ').replace(/[<>]/g, ' ')
  return [plain.replace(/<[^<>]*>/g, ' '), plain.replace(/<[^<>]*>/g, ''), insideTags]
}

/** The whole of every text is read. A check that stopped after some length would be passed by putting that much in front. */
function addressesTheModel(texts: string[]): boolean {
  // Mail is wrapped at some width, so a line break is a space like any other. Only the texts are kept apart
  const folded = texts.map((text) => fold(text).replace(/\s+/g, ' ')).join('\n')
  return INSTRUCTIONS.some((pattern) => pattern.test(folded))
}

/** A word that mixes Latin letters with Cyrillic or Greek ones, which nobody writes by accident: "pаypal" with a Cyrillic а. */
const MIXED_WORD = /(?<!\p{L})(?=\p{L}{0,40}\p{Script=Latin})(?=\p{L}{0,40}[\p{Script=Cyrillic}\p{Script=Greek}])\p{L}{3,40}(?!\p{L})/gu

function mixesAlphabets(subject: string, text: string): boolean {
  if (subject.match(MIXED_WORD)) return true
  return (text.slice(0, 20_000).match(MIXED_WORD)?.length ?? 0) >= 3
}

const wordsOf = (text: string) => new Set(text.slice(0, SCREENED).toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [])

/**
 * Whether the text part says something else than the HTML part. A mail program shows a person the HTML, and an agent
 * is usually given the text, so a message can tell the two different things.
 */
function partsDiffer(text: string, html: string): boolean {
  const said = wordsOf(text)
  if (said.size < 30) return false
  const shown = wordsOf(visibleText(html))
  let missing = 0
  for (const word of said) if (!shown.has(word)) missing++
  return missing / said.size > 0.5
}

/** Warnings that mean someone may be trying to steer the agent. With screening set to `hold`, these keep a message from it. */
export const SUSPICIOUS = new Set(['hidden_text', 'invisible_characters', 'instructions', 'mixed_alphabets', 'lookalike_sender', 'check_failed'])

// ---------------------------------------------------------------------------
// A sender that looks like one the agent knows
// ---------------------------------------------------------------------------

/** A domain as it looks at a glance: digits and letter pairs that pass for letters are read as those letters. */
function atAGlance(domain: string): string {
  // A name written in another alphabet travels as xn--..., and is shown to people in that alphabet
  return fold(domainToUnicode(domain) || domain).replace(/0/g, 'o').replace(/[1|]/g, 'l').replace(/3/g, 'e').replace(/5/g, 's').replace(/rn/g, 'm').replace(/vv/g, 'w')
}

/** Whether one change makes `a` into `b`: a letter more, less or other, or two letters swapped. */
function oneApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const [restA, restB] = [a.slice(start, endA), b.slice(start, endB)]
  if (restA.length <= 1 && restB.length <= 1) return true
  return restA.length === 2 && restB.length === 2 && restA[0] === restB[1] && restA[1] === restB[0]
}

/**
 * Whether a sender's domain resembles one the agent knows without being it: `examp1e.com`, `exampel.com`,
 * `example.com.login.example.net` or a spelling in other alphabets. Subdomains of a known domain are that domain's own.
 */
export function resembles(domain: string, known: string[]): string | null {
  const sender = domain.toLowerCase()
  const glance = atAGlance(sender)
  for (const candidate of new Set(known.map((name) => name.toLowerCase()))) {
    if (!candidate.includes('.') || sender === candidate || sender.endsWith(`.${candidate}`) || candidate.endsWith(`.${sender}`)) continue
    const name = atAGlance(candidate)
    const close = name.length >= 6 && oneApart(glance, name)
    const inside = glance.startsWith(`${name}.`) || glance.startsWith(`${name.replace(/\./g, '-')}.`) || glance.startsWith(`${name.replace(/\./g, '-')}-`)
    if (glance === name || close || inside) return candidate
  }
  return null
}

/** Things worth knowing before acting on a message. They inform and never block by themselves, because each has honest causes. */
export function warningsFor(message: {
  html: string | null
  text: string | null
  subject: string | null
  from: string
  replyTo: string[]
  senderCheckFailed: boolean
  /** Domains the agent knows: its own, those of its rules, and those it has written to */
  knownDomains?: string[]
  /** Other text of a stranger that the agent is shown: the name of the sender, the names of attached files */
  also?: string[]
}): string[] {
  const warnings: string[] = []
  const content = `${message.subject ?? ''}\n${message.text ?? ''}\n${message.html ?? ''}`
  const domain = (address: string) => address.slice(address.lastIndexOf('@') + 1).toLowerCase()
  if (message.senderCheckFailed) warnings.push('sender_check_failed')

  // Strangers write this text. When the checks do not finish in time, that is said instead of passing the message as clean
  const found = withTimeLimit<string[]>(
    400,
    () => {
      const seen: string[] = []
      if (message.html && hasHiddenText(message.html)) seen.push('hidden_text')
      if (TAG_CHARACTERS.test(content.replace(/\u{1F3F4}[\u{E0020}-\u{E007F}]+/gu, '')) || INVISIBLE_RUN.test(content)) seen.push('invisible_characters')
      if (addressesTheModel([message.subject ?? '', ...(message.also ?? []), message.text ?? '', ...(message.html ? readings(message.html) : [])])) seen.push('instructions')
      if (mixesAlphabets(message.subject ?? '', message.text ?? '')) seen.push('mixed_alphabets')
      if (message.text && message.html && partsDiffer(message.text, message.html)) seen.push('parts_differ')
      return seen
    },
    ['check_failed'],
  )
  warnings.push(...found)
  if (message.knownDomains && resembles(domain(message.from), message.knownDomains)) warnings.push('lookalike_sender')
  if (message.replyTo.some((address) => domain(address) !== domain(message.from))) warnings.push('reply_to_differs')
  return warnings
}
