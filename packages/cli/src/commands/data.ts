import { createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Command } from 'commander'
import { resolveConfig } from '../config.js'
import { createClient } from '../client.js'
import { run } from '../run.js'

interface Erased {
  suppressed: boolean
  contacts: number
  messages: number
  emails: number
  approvals: number
  rules: number
  rawMessagesLeftInStorage: number
}

export const dataCommand = new Command('data').description('Take your data out of Pigeons, or take a person out of your data')

dataCommand
  .command('export')
  .description('Write everything your organization holds to a file: agents, mail, contacts, rules, tasks and the log. Needs a key without scopes')
  .option('--out <file>', 'Where to write it', 'pigeons-export.json')
  .action(
    run(async ({ out }: { out: string }) => {
      const config = resolveConfig()
      const reply = await fetch(`${config.url}/v1/organization/export`, { headers: { 'x-api-key': config.apiKey } })
      if (!reply.ok || !reply.body) {
        const failure = (await reply.json().catch(() => null)) as { error?: { message?: string } } | null
        throw new Error(failure?.error?.message ?? `HTTP ${reply.status}`)
      }
      // It holds mail and addresses: only the current user may read it, and a file already there is not replaced
      const file = createWriteStream(out, { mode: 0o600, flags: 'wx' })
      try {
        await pipeline(Readable.fromWeb(reply.body as Parameters<typeof Readable.fromWeb>[0]), file)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${out} is already there. Name another file with --out`)
        await rm(out, { force: true })
        throw err
      }
      console.log(`✓ Wrote ${out} (${file.bytesWritten} bytes). It holds mail and addresses: keep it somewhere safe`)
      console.log('  Not in it: keys, webhook secrets and Slack tokens, and the original files of received mail in your S3 bucket')
    }),
  )

dataCommand
  .command('erase <address>')
  .description('Delete what your organization holds about one address: the contact, mail to and from it, held messages, rules. Needs a key without scopes')
  .option('--keep-contactable', 'Do not put the address on the suppression list, so that it can be written to again')
  .option('--yes', 'Do it. Without this, nothing is deleted')
  .action(
    run(async (address: string, opts: { keepContactable?: boolean; yes?: boolean }) => {
      if (!opts.yes) {
        console.log(`This deletes the contact ${address}, every message to or from it, and what was held or ruled for it. It cannot be undone.`)
        console.log(`Run it again with --yes to go ahead: pigeons data erase ${address} --yes`)
        process.exitCode = 1
        return
      }
      const erased = await createClient(resolveConfig()).post<Erased>('/v1/organization/erase', { address, keepContactable: opts.keepContactable ?? false })
      console.log(`✓ Erased ${address}: ${erased.contacts} contact(s), ${erased.messages} message(s), ${erased.emails} email(s), ${erased.approvals} held message(s), ${erased.rules} rule(s)`)
      console.log(erased.suppressed ? '  The address stays on the suppression list, stored as a hash, so nothing is sent to it again' : '  The address can be written to again')
      if (erased.rawMessagesLeftInStorage > 0) {
        console.log(`  ${erased.rawMessagesLeftInStorage} original file(s) of received mail are still in your S3 bucket. Pigeons does not delete from the bucket: remove them there, or set a lifecycle rule`)
      }
    }),
  )
