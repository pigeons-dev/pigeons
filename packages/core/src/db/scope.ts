import { and, eq, inArray, sql, type Column, type SQL } from 'drizzle-orm'

/** Conditions that name the rows themselves */
const naming = new WeakSet<SQL>()

/**
 * Rows by their ids, any number of them. With several ids SQLite would rather go through everything the organization
 * has than look up each one, so `inOrganization` then only checks the organization and does not search by it.
 */
export function oneOf(id: Column, ids: string[]): SQL {
  return namingRows(inArray(id, ids))
}

export function namingRows(condition: SQL): SQL {
  naming.add(condition)
  return condition
}

/**
 * The WHERE clause for a row that belongs to an organization. Every query on such a table goes through this, so
 * one organization can never read or change another's data. src/__tests__/organization-scope.test.ts checks the
 * source for queries that do not.
 *
 * A few lookups start from an id that is unique across the server and has no organization yet, such as a tracking
 * pixel or a delivery event. Those carry a `cross-organization:` comment that says why, and take the organization
 * from the row they find.
 */
export function inOrganization(
  table: { organizationId: Column },
  organizationId: string,
  ...conditions: (SQL | undefined)[]
): SQL {
  const named = conditions.some((condition) => condition && naming.has(condition))
  // A plus before a column keeps SQLite from using an index for it. It changes nothing else
  return and(named ? sql`+${table.organizationId} = ${organizationId}` : eq(table.organizationId, organizationId), ...conditions)!
}
