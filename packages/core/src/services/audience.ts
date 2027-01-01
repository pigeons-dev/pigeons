import { asc, gt } from 'drizzle-orm'
import { contacts } from '../db/schema.js'
import { breathe } from '../db/batches.js'
import { inOrganization } from '../db/scope.js'
import { matchAudienceFilter } from './audience-filter.js'
import type { DB } from '../db/index.js'

const PAGE = 1000

/** The ids of everyone a campaign goes to, in the order they were added. Read a page at a time: a list can be very long. */
export async function audienceOf(db: DB, organizationId: string, filter: Record<string, unknown> | null, without: Set<string> = new Set()): Promise<string[]> {
  const chosen: Array<{ id: string; createdAt: string }> = []
  for (let after = ''; ; ) {
    const page = await db.select().from(contacts).where(inOrganization(contacts, organizationId, gt(contacts.email, after))).orderBy(asc(contacts.email)).limit(PAGE)
    for (const contact of page) {
      if (contact.unsubscribed || contact.bounced || contact.complained || without.has(contact.email)) continue
      if (!filter || matchAudienceFilter(contact, filter)) chosen.push({ id: contact.id, createdAt: contact.createdAt })
    }
    if (page.length < PAGE) break
    after = page[page.length - 1].email
    await breathe()
  }
  return chosen.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0)).map(({ id }) => id)
}
