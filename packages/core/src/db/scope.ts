import { and, eq, type Column, type SQL } from 'drizzle-orm'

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
  return and(eq(table.organizationId, organizationId), ...conditions)!
}
