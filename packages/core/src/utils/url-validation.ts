import dns from 'node:dns'
import net from 'node:net'
import { Agent, fetch as undiciFetch, type RequestInit, type Response } from 'undici'
import { ValidationError } from './errors.js'

const ALLOWED_SCHEMES = new Set(['http:', 'https:'])
const BLOCKED_MESSAGE = 'Webhook URL must not resolve to a private or reserved IP address'

// Addresses a webhook must never reach: loopback, private networks, link-local (cloud metadata), multicast and
// other reserved ranges. BlockList also applies the IPv4 rules to IPv4-mapped IPv6 addresses (::ffff:a.b.c.d).
const blocked = new net.BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, including cloud metadata endpoints
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, including broadcast
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4')
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96], // NAT64, embeds an IPv4 address
  ['64:ff9b:1::', 48],
  ['100::', 64], // discard
  ['2001::', 32], // Teredo, embeds an IPv4 address
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4, embeds an IPv4 address
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local
  ['ff00::', 8], // multicast
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6')
}

/** Whether an IP address is one a webhook must not be delivered to. Anything that is not an IP is blocked. */
export function isBlockedAddress(ip: string): boolean {
  const family = net.isIP(ip)
  if (family === 4) return blocked.check(ip, 'ipv4')
  if (family === 6) return blocked.check(ip, 'ipv6')
  return true
}

/**
 * Validate a webhook URL is safe to fetch.
 * Checks the scheme, then rejects the URL if its host is, or resolves to, a private or reserved address.
 *
 * This gives a clear error when a webhook is created or updated. It does not make a later fetch safe on its own,
 * because DNS can answer differently the next time. Deliveries must go through fetchWebhook.
 */
export async function validateWebhookUrl(url: string): Promise<void> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new ValidationError('Invalid webhook URL')
  }

  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    throw new ValidationError(
      `Webhook URL scheme must be http or https, got '${parsed.protocol.replace(':', '')}'`,
    )
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '') // strip IPv6 brackets

  let addresses: string[]
  if (net.isIP(hostname)) {
    addresses = [hostname]
  } else {
    try {
      const results = await dns.promises.lookup(hostname, { all: true })
      addresses = results.map((result) => result.address)
    } catch {
      throw new ValidationError(`Cannot resolve webhook hostname '${parsed.hostname}'`)
    }
  }

  if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
    throw new ValidationError(BLOCKED_MESSAGE)
  }
}

/**
 * DNS lookup used for the webhook connection itself. The addresses checked here are the ones the socket connects
 * to, so a hostname cannot pass validation and then resolve to an internal address (DNS rebinding).
 */
export const safeLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, results) => {
    if (err) return callback(err, [])
    if (results.length === 0 || results.some((result) => isBlockedAddress(result.address))) {
      return callback(new Error(BLOCKED_MESSAGE), [])
    }
    if (options.all) callback(null, results)
    else callback(null, results[0].address, results[0].family)
  })
}

const webhookAgent = new Agent({ connect: { lookup: safeLookup } })

/**
 * Fetch a webhook URL safely: the host is validated, the connection is pinned to the validated addresses, and
 * redirects are not followed (a redirect could point at an internal address).
 */
export async function fetchWebhook(url: string, init: RequestInit = {}): Promise<Response> {
  await validateWebhookUrl(url)
  return undiciFetch(url, { ...init, redirect: 'manual', dispatcher: webhookAgent })
}
