import {
  SESv2Client,
  CreateEmailIdentityCommand,
  GetEmailIdentityCommand,
  DeleteEmailIdentityCommand,
  PutEmailIdentityMailFromAttributesCommand,
} from '@aws-sdk/client-sesv2'
import { eq, inArray, like, or } from 'drizzle-orm'
import { DEFAULT_ORGANIZATION_ID, domains } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { domainAndParents, domainOf, isMultiTenant } from './domain-policy.js'
import { generateId } from '../utils/id.js'
import { NotFoundError, ConflictError } from '../utils/errors.js'
import type { DB } from '../db/index.js'
import { awsClientConfig } from '../utils/aws.js'
import type { Config } from '../config.js'

function getSesClient(config: Config): SESv2Client {
  return new SESv2Client(awsClientConfig(config))
}

function buildRecords(
  domain: string,
  region: string,
  dkimTokens: string[],
): Array<{ type: string; name: string; value: string; ttl: number; status: string; purpose: string }> {
  const records = dkimTokens.map((token) => ({
    type: 'CNAME',
    name: `${token}._domainkey.${domain}`,
    value: `${token}.dkim.amazonses.com`,
    ttl: 3600,
    status: 'pending',
    purpose: 'dkim',
  }))

  records.push(
    {
      type: 'TXT',
      name: `mail.${domain}`,
      value: 'v=spf1 include:amazonses.com ~all',
      ttl: 3600,
      status: 'pending',
      purpose: 'spf',
    },
    {
      type: 'MX',
      name: `mail.${domain}`,
      value: `10 feedback-smtp.${region}.amazonses.com`,
      ttl: 3600,
      status: 'pending',
      purpose: 'mail_from',
    },
    {
      type: 'MX',
      name: domain,
      value: `10 inbound-smtp.${region}.amazonaws.com`,
      ttl: 3600,
      status: 'pending',
      purpose: 'inbound',
    },
    {
      type: 'TXT',
      name: `_dmarc.${domain}`,
      value: `v=DMARC1; p=quarantine; rua=mailto:dmarc@${domain}`,
      ttl: 3600,
      status: 'pending',
      purpose: 'dmarc',
    },
  )

  return records
}

const domainTaken = (domain: string) =>
  new ConflictError(`The domain '${domain}' is already in use on this server`, 'domain_taken')

/**
 * With several organizations on one AWS account, a domain that is already verified there would work at once for
 * whoever registers it here, and so would its subdomains. So an organization cannot register a domain that
 * overlaps another organization's, the server's own sender, or an SES identity it did not create itself.
 */
async function requireUnclaimedDomain(db: DB, config: Config, organizationId: string, ses: SESv2Client, domain: string) {
  const overlapping = await db
    .select({ organizationId: domains.organizationId, domain: domains.domain })
    .from(domains)
    // cross-organization: the domain, its parents and its subdomains must not belong to someone else
    .where(or(inArray(domains.domain, domainAndParents(domain)), like(domains.domain, `%.${domain}`)))
  if (overlapping.some((row) => row.organizationId !== organizationId)) throw domainTaken(domain)
  if (organizationId === DEFAULT_ORGANIZATION_ID) return

  const serverDomain = domainOf(config.fromEmail)
  if (domainAndParents(domain).includes(serverDomain) || domainAndParents(serverDomain).includes(domain)) {
    throw domainTaken(domain)
  }

  const own = new Set(overlapping.map((row) => row.domain))
  for (const name of domainAndParents(domain)) {
    if (own.has(name)) continue
    try {
      await ses.send(new GetEmailIdentityCommand({ EmailIdentity: name }))
    } catch (err: any) {
      if (err.name === 'NotFoundException') continue
      throw err
    }
    throw domainTaken(domain)
  }
}

export async function addDomain(db: DB, config: Config, organizationId: string, name: string) {
  const domainName = name.toLowerCase()
  const [existing] = await db
    .select()
    .from(domains)
    .where(inOrganization(domains, organizationId, eq(domains.domain, domainName)))
    .limit(1)

  if (existing) throw new ConflictError(`Domain '${domainName}' already exists`)

  const ses = getSesClient(config)
  if (isMultiTenant(config)) await requireUnclaimedDomain(db, config, organizationId, ses, domainName)

  let dkimTokens: string[] = []

  try {
    const response = await ses.send(
      new CreateEmailIdentityCommand({ EmailIdentity: domainName }),
    )
    dkimTokens = response.DkimAttributes?.Tokens ?? []
  } catch (err: any) {
    if (err.name === 'AlreadyExistsException') {
      if (isMultiTenant(config) && organizationId !== DEFAULT_ORGANIZATION_ID) throw domainTaken(domainName)
      const existing = await ses.send(
        new GetEmailIdentityCommand({ EmailIdentity: domainName }),
      )
      dkimTokens = existing.DkimAttributes?.Tokens ?? []
    } else {
      throw err
    }
  }

  const records = buildRecords(domainName, config.aws.region, dkimTokens)
  const id = generateId('domain')

  await db.insert(domains).values({
    organizationId: organizationId,
    id,
    domain: domainName,
    region: config.aws.region,
    dkimTokens,
    records,
  })

  return { id, domain: domainName, verificationStatus: 'pending', records }
}

export async function verifyDomain(db: DB, config: Config, organizationId: string, id: string) {
  const [dom] = await db.select().from(domains).where(inOrganization(domains, organizationId, eq(domains.id, id))).limit(1)
  if (!dom) throw new NotFoundError('Domain', id)

  const ses = getSesClient(config)
  const response = await ses.send(
    new GetEmailIdentityCommand({ EmailIdentity: dom.domain }),
  )

  // SES found the records in DNS. SigningEnabled says nothing about that: it is on from the start, for any domain
  const dkimVerified = response.DkimAttributes?.Status === 'SUCCESS'
  const verificationStatus = dkimVerified ? 'verified' : 'pending'

  const updatedRecords = (dom.records ?? []).map((r) => {
    if (r.purpose === 'dkim' && dkimVerified) return { ...r, status: 'verified' }
    return r
  })

  await db
    .update(domains)
    .set({
      verificationStatus: verificationStatus as 'pending' | 'verified' | 'failed',
      records: updatedRecords,
    })
    .where(inOrganization(domains, organizationId, eq(domains.id, id)))

  if (dkimVerified && dom.verificationStatus !== 'verified') {
    try {
      await ses.send(
        new PutEmailIdentityMailFromAttributesCommand({
          EmailIdentity: dom.domain,
          MailFromDomain: `mail.${dom.domain}`,
        }),
      )
    } catch {
      // Non-critical  - MAIL FROM can be configured later
    }
  }

  return { ...dom, verificationStatus, records: updatedRecords }
}

export async function listDomains(db: DB, organizationId: string) {
  return db.select().from(domains).where(inOrganization(domains, organizationId))
}

export async function deleteDomain(db: DB, config: Config, organizationId: string, id: string) {
  const [dom] = await db.select().from(domains).where(inOrganization(domains, organizationId, eq(domains.id, id))).limit(1)
  if (!dom) throw new NotFoundError('Domain', id)

  const ses = getSesClient(config)
  try {
    await ses.send(new DeleteEmailIdentityCommand({ EmailIdentity: dom.domain }))
  } catch {
    // Domain may not exist in SES anymore
  }

  await db.delete(domains).where(inOrganization(domains, organizationId, eq(domains.id, id)))
  return { id, deleted: true }
}
