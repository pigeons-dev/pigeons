import { withTimeLimit } from '../utils/time-limit.js'

// What an agent is about to send is checked for the two things someone who steers it would want out: a credential,
// and data packed into the address of a link or a picture, which reaches a server as soon as the mail is opened.
// A match does not refuse the message. It is held, and a person decides.

export type OutboundFinding = 'secret_found' | 'data_in_link'

const DASHES = '-'.repeat(5)

/** Each of these is a shape that only a credential has, so ordinary text does not match by accident */
const SECRETS: RegExp[] = [
  // The first line of a private key in a file. Written in two parts so that this file is not taken for one
  new RegExp(`${DASHES}BEGIN [A-Z ]{0,30}PRIVATE KEY${DASHES}`),
  // Pigeons' own keys and webhook secrets
  /\bpgn_(?:plat_|agt_|a2a_)?[A-Za-z0-9_-]{32,}/,
  /\bwhsec_[A-Za-z0-9+/=]{24,}/,
  // AWS, GitHub, Slack, Google, Stripe, and the keys of model providers
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/,
  /\bxox[abeprs]-[A-Za-z0-9-]{10,}/,
  /\bxapp-[0-9]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\b[sr]k_live_[0-9A-Za-z]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{32,}/,
  // A signed token: three parts, the first two starting the way encoded JSON does
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  // "password: Xy12-..." and the like: a name of a credential, then a value with both letters and digits
  /\b(?:password|passwd|passphrase|secret|api[ _-]?key|access[ _-]?token|auth[ _-]?token)["']?\s{0,3}[:=]\s{0,3}["']?(?=[^\s"']{0,60}[0-9])(?=[^\s"']{0,60}[A-Za-z])[^\s"']{8,}/i,
]

/** A part of an address this long holds more than a name or an id */
const LONG_PART = 120
const ADDRESS = /https?:\/\/[^\s"'<>)\]]{1,8192}/gi
const MAX_ADDRESSES = 2000

function hasDataInLink(content: string): boolean {
  let seen = 0
  for (const [address] of content.matchAll(ADDRESS)) {
    if (++seen > MAX_ADDRESSES) return true
    // What stands between the marks that structure an address
    if (address.slice(address.indexOf('//') + 2).split(/[/?&=#.;,:@]/).some((part) => part.length >= LONG_PART)) return true
  }
  return /\bdata:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{200,}/i.test(content)
}

/**
 * What stands out in a message before it leaves. When the check does not finish in time the message counts as
 * suspicious: text that makes a pattern slow is not ordinary text.
 */
export function outboundFinding(message: { subject?: string; text?: string; html?: string }): OutboundFinding | null {
  const content = `${message.subject ?? ''}\n${message.text ?? ''}\n${message.html ?? ''}`
  return withTimeLimit<OutboundFinding | null>(
    300,
    () => (SECRETS.some((pattern) => pattern.test(content)) ? 'secret_found' : hasDataInLink(content) ? 'data_in_link' : null),
    'secret_found',
  )
}
