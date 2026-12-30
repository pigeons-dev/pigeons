import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { getTableColumns, is } from 'drizzle-orm'
import { SQLiteTable } from 'drizzle-orm/sqlite-core'
import * as schema from '../db/schema.js'
import { ORGANIZATION_TABLES } from '../services/organization-service.js'

// One forgotten condition would show one organization's data to another, so this reads the source and fails on any
// query that touches an organization's table without `inOrganization` or a `cross-organization:` comment.

const owned = (Object.entries(schema) as [string, unknown][]).filter(
  (entry): entry is [string, SQLiteTable] => is(entry[1], SQLiteTable) && 'organizationId' in getTableColumns(entry[1]),
)
const ownedNames = new Set(owned.map(([name]) => name))

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path)
    return entry.name.endsWith('.ts') ? [path] : []
  })
}

/** Index of the bracket that closes the one at `open`, skipping strings and comments. */
function closing(source: string, open: number): number {
  let depth = 0
  for (let i = open; i < source.length; i++) {
    const c = source[i]
    if (c === '/' && source[i + 1] === '/') {
      i = source.indexOf('\n', i)
    } else if (c === "'" || c === '"' || c === '`') {
      for (i++; source[i] !== c; i++) if (source[i] === '\\') i++
    } else if (c === '(') {
      depth++
    } else if (c === ')' && --depth === 0) {
      return i
    }
  }
  throw new Error('Unbalanced brackets')
}

/** Queries on owned tables that are not limited to one organization. */
function unscoped(source: string): string[] {
  const problems: string[] = []
  const line = (index: number) => source.slice(0, index).split('\n').length

  for (const match of source.matchAll(/\.(from|update|delete|\w*[jJ]oin)\((\w+)/g)) {
    const table = match[2]
    if (!ownedNames.has(table)) continue

    let end = closing(source, match.index + match[0].indexOf('('))
    let where = ''
    for (;;) {
      const next = /^(?:\s|\/\/[^\n]*\n)*\.(\w+)\(/.exec(source.slice(end + 1))
      if (!next) break
      const open = end + next[0].length
      end = closing(source, open)
      if (next[1] === 'where') where = source.slice(open + 1, end).trim()
    }

    const before = source.slice(0, match.index).split('\n').slice(-4).join('\n')
    const excused = (before + source.slice(match.index, end)).includes('cross-organization:')
    const scoped = new RegExp(`^inOrganization\\(\\s*${table},`).test(where)
    if (!scoped && !excused) problems.push(`line ${line(match.index)}: ${table}`)
  }

  if (/\bdb\.query\b/.test(source)) problems.push('uses db.query, which this check cannot read')
  if (/\bdb\.(run|all|get|values)\s*[(<]/.test(source)) problems.push('runs raw SQL, which this check cannot read')
  return problems
}

describe('every query stays inside one organization', () => {
  const root = join(import.meta.dirname, '..')
  it.each(sources(root).map((path) => path.slice(root.length + 1)))('%s', (path) => {
    expect(unscoped(readFileSync(join(root, path), 'utf8'))).toEqual([])
  })

  it('notices a query that is not limited', () => {
    expect(unscoped('await db.select().from(emails).where(eq(emails.id, id))')).toEqual(['line 1: emails'])
    expect(unscoped('await db.select().from(emails)')).toEqual(['line 1: emails'])
    expect(unscoped('await db.delete(contacts)\n  .where(inOrganization(emails, org, x))')).toEqual(['line 1: contacts'])
    expect(unscoped('db.update(emails).set({ a: f(")") }).where(inOrganization(emails, org, x))')).toEqual([])
  })
})

describe('organization data', () => {
  it('is deleted with the organization, from every table that holds it', () => {
    expect(new Set(ORGANIZATION_TABLES)).toEqual(new Set(owned.map(([, table]) => table)))
  })

  it('cannot be stored without saying whose it is', () => {
    for (const [, table] of owned) {
      const column = (getTableColumns(table) as Record<string, { notNull: boolean; hasDefault: boolean }>).organizationId
      expect(column.notNull).toBe(true)
      expect(column.hasDefault).toBe(false)
    }
  })
})
