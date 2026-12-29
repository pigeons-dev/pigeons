import { eq, inArray } from 'drizzle-orm'
import { DEFAULT_ORGANIZATION_ID, domains, organizations } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { UnprocessableError } from '../utils/errors.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

/** With a platform key the server holds several organizations, and each may only use its own domains. */
export function isMultiTenant(config: Pick<Config, 'platformKey'>): boolean {
  return Boolean(config.platformKey)
}

export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase()
}

/** `mail.example.com` gives itself and `example.com`. A bare top-level domain is never included. */
export function domainAndParents(domain: string): string[] {
  const labels = domain.toLowerCase().split('.')
  return labels.slice(0, -1).map((_, i) => labels.slice(i).join('.'))
}

/**
 * Refuses an address on a domain the organization has not registered. A registered domain covers its subdomains,
 * as it does in SES. The Default organization belongs to the operator, so it only has to stay off domains that
 * other organizations registered. With a single organization nothing is checked.
 */
export async function requireOwnDomain(
  db: DB,
  config: Pick<Config, 'platformKey'>,
  organizationId: string,
  address: string,
): Promise<void> {
  if (!isMultiTenant(config)) return

  const domain = domainOf(address)
  const holders = await db
    .select({ organizationId: domains.organizationId })
    .from(domains)
    // cross-organization: finds which organization, if any, holds the domain
    .where(inArray(domains.domain, domainAndParents(domain)))

  if (holders.some((holder) => holder.organizationId === organizationId)) return
  if (holders.length === 0 && organizationId === DEFAULT_ORGANIZATION_ID) return
  throw new UnprocessableError(
    `The domain '${domain}' is not registered to this organization. Add it with POST /v1/domains first`,
    'domain_not_registered',
  )
}

/** The address an email is sent from: the one asked for, else the organization's default, else the server's. */
export async function resolveSender(
  db: DB,
  config: Pick<Config, 'platformKey' | 'fromEmail'>,
  organizationId: string,
  requested?: string | null,
): Promise<string> {
  let from = requested ?? null
  if (!from) {
    const [organization] = await db
      .select({ fromEmail: organizations.fromEmail })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .limit(1)
    from = organization?.fromEmail ?? null
  }
  // The server's address is the operator's, so other organizations do not send from it
  if (!from && (!isMultiTenant(config) || organizationId === DEFAULT_ORGANIZATION_ID)) from = config.fromEmail
  if (!from) {
    throw new UnprocessableError('Give a from address, or set fromEmail on the organization', 'sender_required')
  }
  await requireOwnDomain(db, config, organizationId, from)
  return from
}

/** The organization that registered an address's domain, or null. */
export async function organizationForAddress(db: DB, address: string): Promise<string | null> {
  const [holder] = await db
    .select({ organizationId: domains.organizationId })
    .from(domains)
    // cross-organization: inbound mail names an address, and the domain says whose it is
    .where(inArray(domains.domain, domainAndParents(domainOf(address))))
    .limit(1)
  return holder?.organizationId ?? null
}

/** Whether the organization itself registered this exact domain. */
export async function hasDomain(db: DB, organizationId: string, domain: string): Promise<boolean> {
  const [row] = await db
    .select({ id: domains.id })
    .from(domains)
    .where(inOrganization(domains, organizationId, eq(domains.domain, domain.toLowerCase())))
    .limit(1)
  return Boolean(row)
}
