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
import { agentCommand } from './commands/agents.js'
import { approvalsCommand } from './commands/approvals.js'
import { listenCommand } from './commands/listen.js'
import { a2aCommand } from './commands/a2a.js'
import { slackCommand } from './commands/slack.js'
import { taskCommand } from './commands/tasks.js'
import { auditCommand } from './commands/audit.js'
import { inboxesCommand } from './commands/inboxes.js'
import { keyCommand } from './commands/keys.js'
import { orgCommand } from './commands/organizations.js'
import { webhooksCommand } from './commands/webhooks.js'
import { campaignsCommand } from './commands/campaigns.js'
import { sequencesCommand } from './commands/sequences.js'
import { topicsCommand } from './commands/topics.js'
import { statusCommand } from './commands/status.js'
import { settingsCommand } from './commands/settings.js'
import { sendingCommand, suppressionsCommand } from './commands/sending.js'
import { dataCommand } from './commands/data.js'
import { setupCommand } from './commands/setup.js'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }

/** The whole command line, with every command on it. Run by index.ts, and read by the tests to know what there is. */
export const program = new Command()

program
  .name('pigeons')
  .description('CLI for managing a Pigeons email infrastructure instance')
  .version(version)
  .option('--url <url>', 'Pigeons instance URL')
  .option('--api-key <key>', 'API key')

// Make --url and --api-key work on every command: the commands read the connection from the environment
program.hook('preAction', (command) => {
  const { url, apiKey } = command.opts<{ url?: string; apiKey?: string }>()
  if (url) process.env.PIGEONS_URL = url
  if (apiKey) process.env.PIGEONS_API_KEY = apiKey
})

program.addCommand(loginCommand)
program.addCommand(whoamiCommand)
program.addCommand(sendCommand)
program.addCommand(emailsCommand)
program.addCommand(domainsCommand)
program.addCommand(templatesCommand)
program.addCommand(contactsCommand)
program.addCommand(suppressionsCommand)
program.addCommand(sendingCommand)
program.addCommand(agentCommand)
program.addCommand(approvalsCommand)
program.addCommand(taskCommand)
program.addCommand(slackCommand)
program.addCommand(a2aCommand)
program.addCommand(listenCommand)
program.addCommand(inboxesCommand)
program.addCommand(webhooksCommand)
program.addCommand(campaignsCommand)
program.addCommand(sequencesCommand)
program.addCommand(topicsCommand)
program.addCommand(statusCommand)
program.addCommand(keyCommand)
program.addCommand(orgCommand)
program.addCommand(settingsCommand)
program.addCommand(auditCommand)
program.addCommand(dataCommand)
program.addCommand(setupCommand)
