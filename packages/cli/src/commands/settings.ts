import { Command } from 'commander'
import { resolveConfig } from '../config.js'
import { createClient } from '../client.js'
import { run } from '../run.js'

const api = () => createClient(resolveConfig())

function show(organization: Record<string, string | null>) {
  console.log(`Organization:   ${organization.name} (${organization.id})`)
  console.log(`Default domain: ${organization.defaultDomain ?? '-'}`)
  console.log(`Default sender: ${organization.fromEmail ?? '-'}`)
  console.log(`Approver:       ${organization.approverEmail ?? '-'}`)
  console.log(`AI notice:      ${organization.aiNotice ?? '-'}`)
}

export const settingsCommand = new Command('settings').description("Show or change your organization's settings")

settingsCommand
  .command('show', { isDefault: true })
  .description('Show the settings')
  .action(run(async () => show(await api().get('/v1/organization'))))

settingsCommand
  .command('set')
  .description('Change settings. Use none to clear one')
  .option('--approver-email <address>', 'Who gets an email when an agent message waits for approval')
  .option('--ai-notice <text>', 'A line added to email agents send, such as one saying an AI wrote it')
  .option('--default-domain <domain>', 'Domain for agents created without an address')
  .option('--from-email <address>', 'Sender for email that does not name one')
  .action(
    run(async (opts) => {
      if (Object.keys(opts).length === 0) throw new Error('Nothing to change. See pigeons settings set --help')
      const settings = Object.fromEntries(Object.entries(opts).map(([key, value]) => [key, value === 'none' ? null : value]))
      show(await api().patch('/v1/organization', settings))
    }),
  )
