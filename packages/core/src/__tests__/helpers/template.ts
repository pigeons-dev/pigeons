import * as schema from '../../db/schema.js'
import { generateId } from '../../utils/id.js'
import type { DB } from '../../db/index.js'

/** A template called `basic`. Campaigns and the emails of a sequence need one, or they would be empty. */
export async function addTemplate(db: DB, organizationId: string = schema.DEFAULT_ORGANIZATION_ID): Promise<string> {
  const id = generateId('template')
  await db.insert(schema.templates).values({ id, organizationId, slug: 'basic', name: 'Basic', subject: 'News', body: '<p>Hello {{firstName}}</p>' })
  return id
}
