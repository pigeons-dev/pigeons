import { eq, sql, type SQL } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core'
import { campaigns, sequenceSteps } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import type { DB } from '../db/index.js'

// The numbers of a campaign or a sequence are kept beside it. Many things change them at the same time: the campaign
// that is being sent, people who open it, reports from SES. So nobody reads them, adds one and writes them all back:
// the database adds, in the same step that stores what is counted.

/** The numbers with something added, or taken away, for an update. */
export const plus = (stats: AnySQLiteColumn, by: Record<string, number>): SQL =>
  sql`json_set(${stats}, ${sql.join(
    // The number is written out: SQLite is handed every number as a decimal, and a count of 3.0 is not one
    Object.entries(by).map(([name, n]) => sql`${`$.${name}`}, coalesce(json_extract(${stats}, ${`$.${name}`}), 0) + ${sql.raw(String(Math.trunc(n)))}`),
    sql`, `,
  )})`

type EmailCount = 'sent' | 'failed' | 'delivered' | 'opened' | 'bounced' | 'complained'

/**
 * Counts what happened to an email for the campaign or the step of a sequence that it is part of, if it is. For a
 * batch. With `ifChanged` it counts only when the statement before it changed a row.
 */
export function countEmail(db: DB, organizationId: string, tags: string[] | null, what: EmailCount, { n = 1, ifChanged = false } = {}): Array<BatchItem<'sqlite'> & PromiseLike<unknown>> {
  if (n === 0) return []
  const changed = ifChanged ? sql`changes() > 0` : undefined
  if (tags?.[0] === 'campaign' && tags[1]) {
    return [db.update(campaigns).set({ stats: plus(campaigns.stats, { [what]: n }) }).where(inOrganization(campaigns, organizationId, eq(campaigns.id, tags[1]), changed))]
  }
  // A step has no number for what failed
  if (tags?.[0] === 'sequence' && tags[2] && what !== 'failed') {
    return [db.update(sequenceSteps).set({ stats: plus(sequenceSteps.stats, { [what]: n }) }).where(inOrganization(sequenceSteps, organizationId, eq(sequenceSteps.id, tags[2]), changed))]
  }
  return []
}
