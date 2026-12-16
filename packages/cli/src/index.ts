#!/usr/bin/env node

import { readFileSync } from 'node:fs'
import { Command } from 'commander'
import { resolveConfig, type ResolvedConfig } from './config.js'
import { loginCommand } from './commands/login.js'
import { whoamiCommand } from './commands/whoami.js'
import { sendCommand } from './commands/send.js'
import { emailsCommand } from './commands/emails.js'
import { domainsCommand } from './commands/domains.js'
import { templatesCommand } from './commands/templates.js'
import { contactsCommand } from './commands/contacts.js'
import { inboxesCommand } from './commands/inboxes.js'
import { webhooksCommand } from './commands/webhooks.js'
import { campaignsCommand } from './commands/campaigns.js'
import { sequencesCommand } from './commands/sequences.js'
import { topicsCommand } from './commands/topics.js'
import { statusCommand } from './commands/status.js'
import { setupCommand } from './commands/setup.js'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }

const program = new Command()

program
  .name('pigeons')
  .description('CLI for managing a Pigeons email infrastructure instance')
  .version(version)
  .option('--url <url>', 'Pigeons instance URL')
  .option('--api-key <key>', 'API key')

program.addCommand(loginCommand)
program.addCommand(whoamiCommand)
program.addCommand(sendCommand)
program.addCommand(emailsCommand)
program.addCommand(domainsCommand)
program.addCommand(templatesCommand)
program.addCommand(contactsCommand)
program.addCommand(inboxesCommand)
program.addCommand(webhooksCommand)
program.addCommand(campaignsCommand)
program.addCommand(sequencesCommand)
program.addCommand(topicsCommand)
program.addCommand(statusCommand)
program.addCommand(setupCommand)

program.parse()
