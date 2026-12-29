import { z } from 'zod'

interface Contact {
  tags: string[] | null
  properties: Record<string, unknown> | null
  unsubscribed: boolean
  bounced: boolean
  complained: boolean
  [key: string]: unknown
}

const tag = z.string().min(1)
const value = z.union([z.string(), z.number(), z.boolean(), z.null()])

/**
 * Who a campaign is for. Strict, because a filter that is not understood must never mean everyone: a list such as
 * `{"tags": ["vip"]}` looks right, and used to be passed over.
 */
export const audienceFilterSchema = z
  .strictObject(
    {
      tags: z
        .strictObject({ contains: tag.optional(), containsAny: z.array(tag).min(1).optional(), containsAll: z.array(tag).min(1).optional() }, { error: 'Write {"contains": "vip"}, {"containsAny": [...]} or {"containsAll": [...]}' })
        .refine((tags) => Object.keys(tags).length > 0, 'Say which tags: {"contains": "vip"}')
        .optional(),
      properties: z.record(z.string(), value).refine((properties) => Object.keys(properties).length > 0, 'Name at least one property').optional(),
      email: z.string().optional(),
      firstName: z.string().optional(),
      lastName: z.string().optional(),
      unsubscribed: z.boolean().optional(),
      bounced: z.boolean().optional(),
      complained: z.boolean().optional(),
    },
    { error: (issue) => (issue.code === 'unrecognized_keys' ? `Unknown filter: ${(issue as { keys?: string[] }).keys?.join(', ')}. Use tags, properties, email, firstName or lastName` : undefined) },
  )
  .refine((filter) => Object.keys(filter).length > 0, 'An empty filter names nobody. Leave audienceFilter out to write to every contact')

export type AudienceFilter = z.infer<typeof audienceFilterSchema>

export function matchAudienceFilter(contact: Contact, stored: Record<string, unknown>): boolean {
  const read = audienceFilterSchema.safeParse(stored)
  // Stored by an older version, which took anything. Nobody is written to, rather than everybody
  if (!read.success) return false
  const { tags: wanted, properties, ...fields } = read.data

  const tags = contact.tags ?? []
  if (wanted?.contains && !tags.includes(wanted.contains)) return false
  if (wanted?.containsAny && !wanted.containsAny.some((name) => tags.includes(name))) return false
  if (wanted?.containsAll && !wanted.containsAll.every((name) => tags.includes(name))) return false
  for (const [name, expected] of Object.entries(properties ?? {})) if ((contact.properties ?? {})[name] !== expected) return false
  for (const [name, expected] of Object.entries(fields)) if (contact[name] !== expected) return false
  return true
}
