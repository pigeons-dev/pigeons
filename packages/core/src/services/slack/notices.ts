import { eq } from 'drizzle-orm'
import { agents, approvals, inboxMessages, inboxes, jobs, organizations, outsideAgents, taskMessages, tasks } from '../../db/schema.js'
import { inOrganization } from '../../db/scope.js'
import { approve, getApproval, reject } from '../approvals.js'
import { dropMessage, releaseMessage } from '../screening.js'
import { AppError } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import { generateId } from '../../utils/id.js'
import { findApp, withApp, type SlackApp } from './apps.js'
import { slackError } from './client.js'
import type { DB } from '../../db/index.js'
import type { Config } from '../../config.js'

const ACTIONS = { approve: 'pigeons_approve', allow: 'pigeons_allow', reject: 'pigeons_reject', release: 'pigeons_release', drop: 'pigeons_drop' }
/** Slack shows at most 3000 characters in a block */
const MAX_SHOWN = 2800

const OUTCOME: Record<string, string> = {
  approved: 'Approved and sent',
  rejected: 'Rejected. It was not sent',
  expired: 'The time ran out. It was not sent',
  canceled: 'Withdrawn. It was not sent',
}

// Everything goes into rich text made of bare text, where links and mentions do nothing and lines stay apart. What an
// agent or a stranger wrote is set off as a quote, so that it cannot pass for something Pigeons says
const rich = (type: 'rich_text_section' | 'rich_text_quote', text: string) => ({
  type: 'rich_text' as const, elements: [{ type, elements: [{ type: 'text' as const, text: text.slice(0, 3000) || ' ' }] }],
})
const plain = (text: string) => rich('rich_text_section', text)
const quoted = (text: string) => rich('rich_text_quote', text)
const oneLine = (text: string) => text.replace(/\s+/g, ' ')
const button = (text: string, action: string, id: string, style?: 'primary' | 'danger') => ({
  type: 'button' as const, text: { type: 'plain_text' as const, text }, action_id: action, value: id, ...(style ? { style } : {}),
})

type Kind = 'approvals' | 'email' | 'tasks' | 'reviews'
/** Held mail is decided by the people who decide on approvals, so it is posted when those are */
const switchOf = (kind: Kind) => (kind === 'reviews' ? 'approvals' : kind)

/** Plans a post, when the agent's app is set up for this kind of news. */
export async function planNotice(db: DB, organizationId: string, agentId: string, kind: Kind, id: string): Promise<void> {
  const app = await findApp(db, organizationId, agentId)
  if (app?.status !== 'connected' || !app.notify?.on.includes(switchOf(kind))) return
  await db.insert(jobs).values({ id: generateId('job'), organizationId, type: 'slack.notice', payload: { organizationId, agentId, kind, id } })
}

export async function postNotice(db: DB, payload: { organizationId: string; agentId: string; kind: Kind; id: string }): Promise<void> {
  const { organizationId, agentId, kind, id } = payload
  const app = await findApp(db, organizationId, agentId)
  if (app?.status !== 'connected' || !app.notify) return
  if (kind === 'approvals') return postApproval(db, app, id)
  if (kind === 'reviews') return postReview(db, app, id)
  const news = kind === 'email' ? await emailNews(db, organizationId, id) : await taskNews(db, organizationId, id)
  if (!news) return
  const { channel } = app.notify
  await withApp(db, app, (client) => client.chat.postMessage({ channel, text: 'News from an agent', blocks: [plain(news.head), quoted(news.said)], unfurl_links: false, unfurl_media: false }))
}

interface News { head: string; said: string }

async function emailNews(db: DB, organizationId: string, id: string): Promise<News | null> {
  const [message] = await db.select().from(inboxMessages).where(inOrganization(inboxMessages, organizationId, eq(inboxMessages.id, id))).limit(1)
  if (!message) return null
  const unsure = message.trust === 'unverified' ? ' (sender not verified)' : ''
  return { head: `New email from ${oneLine(message.from)}${unsure}`, said: oneLine(message.subject ?? '(no subject)') }
}

const WARNINGS: Record<string, string> = {
  hidden_text: 'it holds text a person would not see',
  invisible_characters: 'it holds characters that do not show',
  instructions: 'it holds text that addresses an AI and tells it what to do',
  mixed_alphabets: 'it mixes alphabets inside words',
  lookalike_sender: 'its sender looks like one this agent knows, without being it',
  check_failed: 'it could not be checked in time',
}
export const inWords = (warnings: string[]) => warnings.map((warning) => WARNINGS[warning]).filter(Boolean).join(', and ')

/** Says that mail was kept from the agent, and lets an approver release or drop it. */
async function postReview(db: DB, app: SlackApp, id: string): Promise<void> {
  const [message] = await db.select().from(inboxMessages).where(inOrganization(inboxMessages, app.organizationId, eq(inboxMessages.id, id))).limit(1)
  if (!message || message.review !== 'pending') return
  const [agent] = await db.select({ handle: agents.handle }).from(agents).where(inOrganization(agents, app.organizationId, eq(agents.id, app.agentId))).limit(1)
  const unsure = message.trust === 'unverified' ? ' (sender not confirmed)' : ''
  const text = message.text ?? ''
  const blocks = [
    plain(`Mail for ${agent?.handle ?? 'an agent'} was held, because ${inWords(message.warnings ?? []) || 'it looks suspicious'}.\nFrom: ${oneLine(message.from)}${unsure}\nSubject: ${oneLine(message.subject ?? '(no subject)')}`),
    quoted(text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}...` : text),
    { type: 'actions', elements: [button('Release to the agent', ACTIONS.release, id, 'primary'), button('Drop', ACTIONS.drop, id, 'danger')] },
  ]
  await withApp(db, app, (client) => client.chat.postMessage({ channel: app.notify!.channel, text: 'Mail for an agent was held for review', blocks, unfurl_links: false, unfurl_media: false }))
}

async function taskNews(db: DB, organizationId: string, id: string): Promise<News | null> {
  const [message] = await db.select().from(taskMessages).where(inOrganization(taskMessages, organizationId, eq(taskMessages.id, id))).limit(1)
  if (!message) return null
  const [task] = await db.select().from(tasks).where(inOrganization(tasks, organizationId, eq(tasks.id, message.taskId))).limit(1)
  const everyone = await db.select({ id: agents.id, handle: agents.handle }).from(agents).where(inOrganization(agents, organizationId))
  const outside = await db.select({ id: outsideAgents.id, handle: outsideAgents.handle }).from(outsideAgents).where(inOrganization(outsideAgents, organizationId))
  const handle = (agentId?: string) => [...everyone, ...outside].find((agent) => agent.id === agentId)?.handle ?? 'deleted agent'
  const other = message.agentId === task?.fromAgentId ? task?.toAgentId : task?.fromAgentId
  const text = message.text ?? (message.data ? JSON.stringify(message.data) : '')
  const state = message.state && message.state !== 'submitted' ? ` (${message.state.replace('_', ' ')})` : ''
  return { head: `${handle(message.agentId)} to ${handle(other)}${state}`, said: text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}...` : text }
}

/** Asks for a decision, or shows in the same message what became of it. */
async function postApproval(db: DB, app: SlackApp, id: string): Promise<void> {
  const { organizationId } = app
  const approval = await getApproval(db, organizationId, id)
  const { message } = approval
  const to = oneLine(message.toName ?? message.to.join(', '))
  const [agent] = await db.select({ handle: agents.handle }).from(agents).where(inOrganization(agents, organizationId, eq(agents.id, approval.agentId))).limit(1)
  const title = `${agent?.handle ?? 'An agent'} wants to write to ${to}${message.cc?.length ? `, with a copy to ${message.cc.join(', ')}` : ''}`
  const text = message.text ?? ''
  const files = message.attachments?.length ? `\nFiles: ${message.attachments.map((file) => oneLine(file.filename)).join(', ')}` : ''
  const head = (message.subject ? `${title}\nSubject: ${oneLine(message.subject)}` : title) + files
  const blocks: any[] = [plain(head)]

  if (approval.status !== 'pending') {
    if (!approval.slackNotice) return
    const { channel, ts } = approval.slackNotice
    blocks.push(plain(OUTCOME[approval.status]))
    await withApp(db, app, (client) => client.chat.update({ channel, ts, text: OUTCOME[approval.status], blocks }))
    return
  }
  // A job that runs twice does not ask twice
  if (approval.slackNotice) return

  if (approval.reason) blocks.push(plain('Why, in the words of the agent:'), quoted(approval.reason))
  if (approval.why === 'outside_workspace') blocks.push(plain('People outside your workspace can read this.'))
  if (approval.why === 'sender_check_failed') blocks.push(plain('Mail from this address failed its sender check, so it may be forged.'))
  if (approval.why === 'secret_found') blocks.push(plain('The message seems to hold a password or a key.'))
  if (approval.why === 'data_in_link') blocks.push(plain('A link or a picture in the message carries a long piece of data in its address.'))
  if (approval.why === 'sender_not_confirmed') blocks.push(plain('Nobody could confirm that the mail from this address really came from there.'))
  // Nobody approves here what they cannot read here, and that includes everyone it goes to
  const readable = !message.html && text.length <= MAX_SHOWN && head.length <= MAX_SHOWN
  if (approval.reason) blocks.push(plain('The message:'))
  blocks.push(quoted(readable ? text : `${text.slice(0, MAX_SHOWN)}${text.length > MAX_SHOWN ? '...' : ''}`))
  if (!readable) {
    blocks.push(plain(`${message.html ? 'People will see an HTML version that Slack cannot show.' : 'The message or its list of recipients is longer than this.'} Read and approve it with: pigeons approvals show ${id}`))
  }
  blocks.push({
    type: 'actions',
    elements: [
      ...(readable
        ? [button('Approve and send', ACTIONS.approve, id, 'primary'), button('Approve and always allow', ACTIONS.allow, id)]
        : []),
      button('Reject', ACTIONS.reject, id, 'danger'),
    ],
  })
  const posted = await withApp(db, app, (client) =>
    client.chat.postMessage({ channel: app.notify!.channel, text: 'An agent needs your approval', blocks, unfurl_links: false, unfurl_media: false }),
  )
  if (posted.ts && posted.channel) {
    await db.update(approvals).set({ slackNotice: { channel: posted.channel, ts: posted.ts } }).where(inOrganization(approvals, organizationId, eq(approvals.id, id)))
  }
}

interface Interaction {
  type?: string
  api_app_id?: string
  user?: { id?: string }
  channel?: { id?: string }
  message?: { ts?: string }
  actions?: Array<{ action_id?: string; value?: string }>
}

/** Someone pressed a button. It only counts when Slack says it was one of the approvers. */
export async function handleInteraction(db: DB, config: Config, app: SlackApp, payload: Interaction): Promise<void> {
  const action = payload.actions?.[0]
  const userId = payload.user?.id
  const id = action?.value
  if (app.status !== 'connected' || payload.type !== 'block_actions' || !action || !userId || !id) return
  if (!Object.values(ACTIONS).includes(action.action_id ?? '')) return
  const [organization] = await db.select({ status: organizations.status }).from(organizations).where(eq(organizations.id, app.organizationId)).limit(1)
  if (organization?.status !== 'active') return

  const tell = (text: string) =>
    payload.channel?.id
      ? withApp(db, app, (client) => client.chat.postEphemeral({ channel: payload.channel!.id!, user: userId, text })).catch((err) => {
          if (!slackError(err)) throw err
        })
      : undefined
  if (!app.approvers?.some((approver) => approver.id === userId)) {
    await tell('You are not one of the approvers of this agent, so nothing was changed.')
    return
  }
  if (action.action_id === ACTIONS.release || action.action_id === ACTIONS.drop) {
    try {
      // The mail has to be this agent's own
      const [mailbox] = await db.select({ id: inboxes.id }).from(inboxes).where(inOrganization(inboxes, app.organizationId, eq(inboxes.agentId, app.agentId))).limit(1)
      if (!mailbox) return
      const by = `slack:${userId}`
      const release = action.action_id === ACTIONS.release
      if (release) await releaseMessage(db, app.organizationId, id, by, mailbox.id)
      else await dropMessage(db, app.organizationId, id, by, mailbox.id)
      const outcome = release ? 'Released to the agent' : 'Dropped. The agent never sees it'
      const [mail] = await db.select({ from: inboxMessages.from, subject: inboxMessages.subject }).from(inboxMessages).where(inOrganization(inboxMessages, app.organizationId, eq(inboxMessages.id, id))).limit(1)
      const which = plain(`Mail from ${oneLine(mail?.from ?? '')}\nSubject: ${oneLine(mail?.subject ?? '(no subject)')}`)
      const { channel, message } = payload
      if (channel?.id && message?.ts) {
        await withApp(db, app, (client) => client.chat.update({ channel: channel.id!, ts: message.ts!, text: outcome, blocks: [which, plain(outcome)] })).catch((err) => {
          if (!slackError(err)) throw err
        })
      }
    } catch (err) {
      if (!(err instanceof AppError)) logError('A review in Slack failed', err)
      await tell(err instanceof AppError ? err.message : 'That did not work. Nothing was changed.')
    }
    return
  }
  try {
    // The approval has to be this agent's own
    await getApproval(db, app.organizationId, id, { agentId: app.agentId })
    const by = `slack:${userId}`
    if (action.action_id === ACTIONS.reject) await reject(db, app.organizationId, id, { by })
    else await approve(db, config, app.organizationId, id, { by, allow: action.action_id === ACTIONS.allow ? 'address' : undefined })
  } catch (err) {
    if (!(err instanceof AppError)) logError('Approval in Slack failed', err)
    await tell(err instanceof AppError ? err.message : 'It could not be sent. Nothing went out, so you can try again.')
  }
}
