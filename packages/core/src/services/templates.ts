import { eq } from 'drizzle-orm'
import { templates } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { NotFoundError } from '../utils/errors.js'
import type { DB } from '../db/index.js'

/** Finds a template by its id or its slug. Everything that takes a `templateId` goes through here, so all of them take both. */
export async function findTemplate(db: DB, organizationId: string, idOrSlug: string) {
  const [template] = await db
    .select()
    .from(templates)
    .where(inOrganization(templates, organizationId, idOrSlug.startsWith('tpl_') ? eq(templates.id, idOrSlug) : eq(templates.slug, idOrSlug)))
    .limit(1)
  if (!template) throw new NotFoundError('Template', idOrSlug)
  return template
}
