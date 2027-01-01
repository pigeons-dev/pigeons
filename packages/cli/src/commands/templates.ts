import { Command } from 'commander'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { resolveConfig } from '../config.js'
import { createClient } from '../client.js'

interface Template {
  slug: string
  name: string
  version: number
  body: string
}

/** Every template, page after page. */
async function allTemplates(client: ReturnType<typeof createClient>): Promise<Template[]> {
  const all: Template[] = []
  let cursor: string | null = null
  do {
    const page: { data: Template[]; has_more: boolean; next_cursor?: string | null } = await client.get(`/v1/templates${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
    all.push(...page.data)
    cursor = page.has_more ? (page.next_cursor ?? null) : null
  } while (cursor)
  return all
}

export const templatesCommand = new Command('templates').description('Manage templates')

templatesCommand
  .command('list')
  .description('List templates')
  .action(async () => {
    const config = resolveConfig()
    const client = createClient(config)

    try {
      const all = await allTemplates(client)
      if (all.length === 0) {
        console.log('No templates found')
        return
      }
      for (const tpl of all) {
        console.log(`  ${tpl.slug.padEnd(30)} v${tpl.version}  ${tpl.name}`)
      }
    } catch (err) {
      console.error('Failed:', err instanceof Error ? err.message : err)
      process.exit(1)
    }
  })

templatesCommand
  .command('get <slug>')
  .description('Get template details')
  .action(async (slug) => {
    const config = resolveConfig()
    const client = createClient(config)

    try {
      const tpl = await client.get(`/v1/templates/${encodeURIComponent(slug)}`)
      console.log(`Name:    ${tpl.name}`)
      console.log(`Slug:    ${tpl.slug}`)
      console.log(`Subject: ${tpl.subject}`)
      console.log(`Version: ${tpl.version}`)
      console.log(`Created: ${tpl.createdAt}`)
    } catch (err) {
      console.error('Failed:', err instanceof Error ? err.message : err)
      process.exit(1)
    }
  })

templatesCommand
  .command('push <path>')
  .description('Push template(s) from a file or directory')
  .option('--slug <slug>', 'Template slug (defaults to filename)')
  .option('--name <name>', 'Template name')
  .option('--subject <subject>', 'Email subject line')
  .action(async (path, opts) => {
    const config = resolveConfig()
    const client = createClient(config)

    try {
      const files = getTemplateFiles(path)
      if (files.length === 0) {
        console.error('No .tsx or .jsx files found')
        process.exit(1)
      }

      for (const file of files) {
        const source = readFileSync(file, 'utf-8')
        const slug = opts.slug ?? basename(file, extname(file))
        const at = `/v1/templates/${encodeURIComponent(slug)}`
        const there = await client.get(at).then(() => true, (err: { status?: number }) => {
          if (err.status === 404) return false
          throw err
        })

        if (there) {
          // A name and a subject that are not given stay as they are on the server
          const result = await client.patch(at, { body: source, name: opts.name, subject: opts.subject })
          console.log(`  ✓ updated  ${slug}  (v${result.version})`)
        } else {
          const result = await client.post('/v1/templates', { slug, name: opts.name ?? slug, subject: opts.subject ?? '{{subject}}', body: source })
          console.log(`  ✓ created  ${slug}  (v${result.version})`)
        }
      }
    } catch (err) {
      console.error('Failed:', err instanceof Error ? err.message : err)
      process.exit(1)
    }
  })

templatesCommand
  .command('pull <path>')
  .description('Download templates to a directory')
  .action(async (path) => {
    const config = resolveConfig()
    const client = createClient(config)

    try {
      mkdirSync(path, { recursive: true })
      const all = await allTemplates(client)
      for (const tpl of all) {
        // The name comes from the server, and must stay a name in this folder
        if (!/^[a-z0-9-]+$/.test(tpl.slug)) throw new Error(`The server has a template whose name cannot be a file: ${tpl.slug}`)
        const file = join(path, `${tpl.slug}.tsx`)
        writeFileSync(file, tpl.body)
        console.log(`  ✓ ${tpl.slug} → ${file}`)
      }
      console.log(`\nPulled ${all.length} template(s)`)
    } catch (err) {
      console.error('Failed:', err instanceof Error ? err.message : err)
      process.exit(1)
    }
  })

templatesCommand
  .command('preview <slug>')
  .description('Preview a template with sample data')
  .option('--data <json>', 'Template data as JSON')
  .action(async (slug, opts) => {
    const config = resolveConfig()
    const client = createClient(config)

    try {
      const data = opts.data ? JSON.parse(opts.data) : undefined
      const result = await client.post(`/v1/templates/${encodeURIComponent(slug)}/preview`, { data })
      console.log(`Subject: ${result.subject}\n`)
      console.log('--- HTML ---')
      console.log(result.html)
      console.log('\n--- Plain Text ---')
      console.log(result.text)
    } catch (err) {
      console.error('Failed:', err instanceof Error ? err.message : err)
      process.exit(1)
    }
  })

templatesCommand
  .command('delete <slug>')
  .description('Delete a template')
  .action(async (slug) => {
    const config = resolveConfig()
    const client = createClient(config)

    try {
      await client.delete(`/v1/templates/${encodeURIComponent(slug)}`)
      console.log(`✓ Deleted template: ${slug}`)
    } catch (err) {
      console.error('Failed:', err instanceof Error ? err.message : err)
      process.exit(1)
    }
  })

function getTemplateFiles(path: string): string[] {
  const stat = statSync(path)

  if (stat.isFile()) return [path]
  if (stat.isDirectory()) {
    return readdirSync(path)
      .filter((f: string) => f.endsWith('.tsx') || f.endsWith('.jsx'))
      .map((f: string) => join(path, f))
  }
  return []
}
