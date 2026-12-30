import { fileURLToPath } from 'node:url'
import { migrate as drizzleMigrate } from 'drizzle-orm/libsql/migrator'
import { createAgentsForMailboxes } from '../services/agent-service.js'
import { noteSubjects } from '../services/threading.js'
import type { DB } from './index.js'
import type { Config } from '../config.js'

// Resolved from this file (dist/db/migrate.js) so migrations are found when the package is installed from npm
const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url))

export async function migrate(db: DB, _config: Config): Promise<void> {
  try {
    await drizzleMigrate(db, { migrationsFolder })
    console.log('Database migrations applied')
    await noteSubjects(db)
    const created = await createAgentsForMailboxes(db)
    if (created > 0) console.log(`Created ${created} agent(s) for existing inboxes`)
  } catch (err) {
    console.error('Migration failed:', err)
    throw err
  }
}
