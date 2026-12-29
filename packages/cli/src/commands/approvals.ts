import { Command } from 'commander'
import { resolveConfig } from '../config.js'
import { createClient } from '../client.js'
import { run } from '../run.js'

export interface Approval {
  id: string
  agentId: string
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'canceled'
  why: 'new_recipient' | 'sender_check_failed' | 'sender_not_confirmed' | 'outside_workspace' | 'secret_found' | 'data_in_link'
  recipients: string[]
  reason: string | null
  channel: 'email' | 'slack'
  message: { toName?: string; to: string[]; cc?: string[]; subject?: string; text?: string; html?: string; attachments?: Array<{ id: string; filename: string; size: number }> }
  expiresAt: string
  decidedBy: string | null
  decisionReason: string | null
  messageId: string | null
}

const api = () => createClient(resolveConfig())
const toOf = ({ message }: Approval) => message.toName ?? message.to.join(', ')
const at = (id: string) => `/v1/approvals/${encodeURIComponent(id)}`

/** Exit codes for scripts that wait for a decision. */
const EXIT = { approved: 0, rejected: 10, canceled: 10, pending: 11, expired: 12 } as const

/** Waits for a decision and exits with a code a script can branch on. */
export async function waitForDecision(id: string, timeoutSeconds: number): Promise<void> {
  if (!(timeoutSeconds >= 0)) throw new Error('--timeout must be a number of seconds')
  const until = Date.now() + timeoutSeconds * 1000
  let approval: Approval
  do {
    const left = Math.max(0, Math.min(25, Math.ceil((until - Date.now()) / 1000)))
    approval = await api().get<Approval>(`${at(id)}?wait=${left}`)
  } while (approval.status === 'pending' && Date.now() < until)

  const by = approval.decidedBy ? ` by ${approval.decidedBy}` : ''
  const because = approval.decisionReason ? `: ${approval.decisionReason}` : ''
  console.log(approval.status === 'approved' ? `✓ Approved${by} and sent` : `${approval.status}${by}${because}`)
  process.exitCode = EXIT[approval.status]
}

export const approvalsCommand = new Command('approvals')
  .alias('approval')
  .description('Decide on messages agents want to send')

approvalsCommand
  .command('list')
  .description('List messages waiting for a decision')
  .option('--all', 'Also the ones already decided')
  .option('--agent <agent>', 'Only from this agent')
  .option('--limit <n>', 'Max results', '25')
  .action(
    run(async (opts) => {
      const params = new URLSearchParams({ limit: opts.limit })
      if (!opts.all) params.set('status', 'pending')
      if (opts.agent) params.set('agent', opts.agent)
      const result = await api().get<{ data: Approval[]; has_more: boolean }>(`/v1/approvals?${params}`)
      if (result.data.length === 0) console.log('Nothing is waiting')
      for (const approval of result.data) {
        const state = approval.status === 'pending' ? '' : `[${approval.status}] `
        console.log(`${approval.id}  ${state}to ${toOf(approval)}: ${approval.message.subject ?? approval.message.text?.replace(/\s+/g, ' ').slice(0, 60) ?? ''}`)
      }
      if (result.has_more) console.log('\n  ... more results available')
    }),
  )

approvalsCommand
  .command('show <id>')
  .description('Show a held message')
  .action(
    run(async (id: string) => {
      const approval = await api().get<Approval>(at(id))
      const { message } = approval
      console.log(`Status:   ${approval.status}${approval.decidedBy ? ` by ${approval.decidedBy}` : ''}`)
      console.log(`To:       ${toOf(approval)}`)
      if (message.cc?.length) console.log(`Cc:       ${message.cc.join(', ')}`)
      if (approval.channel === 'email') console.log(`Subject:  ${message.subject ?? ''}`)
      console.log(
        `Held:     ${{ new_recipient: 'the agent has not talked to', sender_check_failed: 'the sender check failed for', sender_not_confirmed: 'nobody could confirm the sender', secret_found: 'it seems to hold a password or a key, and goes to', data_in_link: 'a link in it carries data in its address, and it goes to', outside_workspace: 'people outside your workspace can read' }[approval.why]} ${approval.channel === 'slack' ? toOf(approval) : approval.recipients.join(', ')}`,
      )
      for (const file of message.attachments ?? []) console.log(`File:     ${file.id}  ${file.filename} (${file.size} bytes)`)
      if (approval.reason) console.log(`Agent:    ${approval.reason}`)
      if (approval.decisionReason) console.log(`Reason:   ${approval.decisionReason}`)
      console.log(`Expires:  ${approval.expiresAt}, and is then not sent`)
      console.log(`\n${message.text ?? message.html ?? ''}`)
      if (message.text && message.html) console.log(`\n--- HTML version, which most people will see ---\n${message.html}`)
    }),
  )

approvalsCommand
  .command('approve <id>')
  .description('Send a held message')
  .option('--allow <scope>', 'Never ask again about this address, or its whole domain: address or domain')
  .option('--subject <subject>', 'Change the subject first')
  .option('--text <text>', 'Change the text first')
  .action(
    run(async (id: string, opts) => {
      const approval = await api().post<Approval>(`${at(id)}/approve`, opts)
      console.log(`✓ Sent to ${toOf(approval)}`)
    }),
  )

approvalsCommand
  .command('reject <id>')
  .description('Drop a held message')
  .option('--reason <reason>', 'The agent can read this')
  .option('--block <scope>', 'Never allow this address, or its whole domain: address or domain')
  .action(
    run(async (id: string, opts) => {
      await api().post<Approval>(`${at(id)}/reject`, opts)
      console.log('✓ Rejected. It was not sent')
    }),
  )

approvalsCommand
  .command('wait <id>')
  .description('Wait for a decision. Exits with 0 sent, 10 rejected, 11 no answer yet, 12 expired')
  .option('--timeout <seconds>', 'How long to wait', '3600')
  .action(run((id: string, opts) => waitForDecision(id, Number(opts.timeout))))
