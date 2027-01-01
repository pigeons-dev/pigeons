#!/usr/bin/env node

import { existsSync } from 'node:fs'
import { createApp } from './app.js'
import { loadConfig } from './config.js'
import { createDatabase } from './db/index.js'
import { migrate } from './db/migrate.js'
import { endWaits } from './middleware/context.js'
import { pruneAudit } from './services/audit.js'
import { pruneMessages, pruneRecords } from './services/retention.js'
import { logError } from './utils/log.js'
import { ensureApiKey } from './services/api-key-service.js'
import { encryptStoredOutsideKeys } from './services/a2a/contacts.js'
import { warnWithoutAccountSuppression } from './services/ses-account.js'
import { resumeSyncs } from './services/a2a/outgoing.js'
import { encryptStoredSlackSecrets } from './services/slack/apps.js'
import { dropUnchecked } from './services/slack/messages.js'
import { createSlackConnections } from './services/slack/sockets.js'
import { encryptStoredWebhookSecrets } from './services/webhook-service.js'
import { configureEncryption } from './utils/secret-box.js'
import { createWorker, resumeJobs } from './workers/queue.js'

async function main() {
  // `npx @pigeons/core` picks up a .env in the current directory; variables already set win
  if (existsSync('.env')) process.loadEnvFile('.env')

  const config = loadConfig()

  const db = createDatabase(config)
  await migrate(db, config)

  configureEncryption(config)
  const secrets = await encryptStoredWebhookSecrets(db)
  if (secrets.updated > 0) console.log(`Encrypted ${secrets.updated} stored webhook secret(s) with the current key`)
  if (secrets.unreadable > 0) {
    console.warn(
      `${secrets.unreadable} webhook secret(s) cannot be decrypted, so those webhooks will not be delivered. ` +
        'Set PIGEONS_ENCRYPTION_KEY to the key they were encrypted with, or list it in PIGEONS_PREVIOUS_ENCRYPTION_KEYS.',
    )
  }

  const slackSecrets = await encryptStoredSlackSecrets(db)
  if (slackSecrets.updated > 0) console.log(`Encrypted ${slackSecrets.updated} stored Slack credential(s) with the current key`)
  if (slackSecrets.unreadable > 0) {
    console.warn(`${slackSecrets.unreadable} Slack credential(s) cannot be decrypted, so those agents are not reachable in Slack. Set the key they were encrypted with.`)
  }
  await dropUnchecked(db)
  const outsideKeys = await encryptStoredOutsideKeys(db)
  if (outsideKeys.unreadable > 0) {
    console.warn(`${outsideKeys.unreadable} key(s) for agents on other servers cannot be decrypted, so tasks for them will fail. Set the key they were encrypted with.`)
  }
  await resumeJobs(db)
  await resumeSyncs(db)

  const apiKeyInfo = await ensureApiKey(db, config.apiKey)
  if (apiKeyInfo.created) {
    console.log('')
    console.log('='.repeat(60))
    console.log("  Your API key (save this  - it won't be shown again):")
    console.log(`  ${apiKeyInfo.key}`)
    console.log('='.repeat(60))
    console.log('')
  }

  const app = createApp(db, config)

  const worker = createWorker(db, config)
  worker.start()
  const slack = createSlackConnections(db, config)
  slack.start()

  const prune = () =>
    Promise.all([pruneAudit(db, config.auditDays ?? 90), pruneRecords(db, config.retentionDays ?? 30), pruneMessages(db)]).catch((err) =>
      logError('Could not clear old records', err),
    )
  // Not before the server answers: after a long time off there can be a lot to clear
  setTimeout(prune, 10_000).unref()
  setInterval(prune, 24 * 60 * 60 * 1000).unref()

  const server = app.listen(config.port, () => {
    console.log(`Pigeons is running on port ${config.port}`)
  })
  // Proxies, load balancers and tunnels keep a connection for a minute and send the next request over it. With the five
  // seconds that Node keeps one, some of those requests meet a connection that is just being closed, and fail
  server.keepAliveTimeout = 75_000
  void warnWithoutAccountSuppression(config)

  let closing = false
  // Told to stop, the server finishes what it has begun and takes on nothing new. A proxy would go on using its open
  // connections, so each is closed with its answer
  server.prependListener('request', (_req, res) => {
    if (closing) res.setHeader('Connection', 'close')
  })
  const shutdown = () => {
    if (closing) process.exit(1)
    closing = true
    console.log('Shutting down...')
    void slack.stop()
    endWaits()
    const answered = new Promise<void>((resolve) => server.close(() => resolve()))
    setInterval(() => server.closeIdleConnections(), 50).unref()
    // What is on its way to SES or to someone's server is waited for, but not for ever
    const patience = new Promise<void>((resolve) => setTimeout(resolve, 8000))
    void Promise.all([answered, Promise.race([worker.stop(), patience])]).then(() => process.exit(0))
    // What is left after that is cut, such as a caller that does not read its answer
    setTimeout(() => server.closeAllConnections(), 5000).unref()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((err) => {
  console.error('Failed to start Pigeons:', err)
  process.exit(1)
})
