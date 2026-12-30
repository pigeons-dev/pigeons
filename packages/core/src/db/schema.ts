import {
  sqliteTable,
  text,
  integer,
  blob,
  index,
  uniqueIndex,
  primaryKey,
} from 'drizzle-orm/sqlite-core'

/**
 * The organization every server starts with. The migration creates it, data from before organizations existed
 * belongs to it, and it is the only one unless PIGEONS_PLATFORM_KEY is set.
 */
export const DEFAULT_ORGANIZATION_ID = 'org_default'

/** What SES found when it checked an inbound message. Values are SES verdicts such as PASS, FAIL and GRAY. */
export interface MessageAuthentication {
  spf?: string
  dkim?: string
  dmarc?: string
  /** SPF passed for exactly the domain in From. It says who sent the mail when that domain has no DMARC */
  spfAligned?: boolean
  /** The sender domain's DMARC policy, when DMARC failed: none, quarantine or reject */
  dmarcPolicy?: string
  spam?: string
  virus?: string
}

function timestamps() {
  return {
    createdAt: text('created_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text('updated_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString())
      .$onUpdateFn(() => new Date().toISOString()),
  }
}

/**
 * The owner of a row. Required, with no default in code: an insert that forgets it fails to compile, and fails
 * in the database too. Read, change and delete rows through `inOrganization` (db/scope.ts).
 */
function owner() {
  return { organizationId: text('organization_id').notNull() }
}

export const organizations = sqliteTable('organizations', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  /** The caller's own id for this organization */
  externalId: text('external_id').unique(),
  status: text('status', {
    enum: ['active', 'suspended'],
  })
    .notNull()
    .default('active'),
  /** Domain for the mailboxes of agents created without an address */
  defaultDomain: text('default_domain'),
  /** Sender for email that does not name one. Falls back to PIGEONS_FROM_EMAIL */
  fromEmail: text('from_email'),
  /** Who is asked, by email, to decide on messages held for approval */
  approverEmail: text('approver_email'),
  /** A line added to email sent with an agent key, such as one saying that an AI wrote it */
  aiNotice: text('ai_notice'),
  /** `paused` stops all email the organization sends, see services/sending.ts */
  sendingStatus: text('sending_status', { enum: ['active', 'paused'] }).notNull().default('active'),
  sendingPausedReason: text('sending_paused_reason', { enum: ['bounce_rate', 'complaint_rate', 'operator'] }),
  sendingPausedAt: text('sending_paused_at'),
  /** Goes up when sending is resumed. Bounces and complaints are counted for each period, so a resumed organization starts clean */
  sendingPeriod: integer('sending_period').notNull().default(0),
  sendingWarnedAt: text('sending_warned_at'),
  /** Recipients outside its own domains that it may write to in a day. Null is no limit */
  dailyRecipientLimit: integer('daily_recipient_limit'),
  /** Days after which mail, Slack messages and finished tasks are deleted. Null keeps them for ever */
  messageRetentionDays: integer('message_retention_days'),
  metadata: text('metadata', { mode: 'json' }).$type<Record<string, unknown>>(),
  ...timestamps(),
})

/** Limits on what an agent sends with its own key. A missing one uses the default in services/policy.ts */
export interface AgentLimits {
  perRecipientPerHour?: number
  newRecipientsPerDay?: number
  turnsPerThreadPerHour?: number
  /** Messages in one task, from both agents together */
  messagesPerTask?: number
  /** New tasks for one other agent */
  tasksPerAgentPerHour?: number
  /** New tasks for all agents together */
  tasksPerHour?: number
  /** Everything the agent sends, by email and, counted apart, in Slack */
  messagesPerHour?: number
  messagesPerDay?: number
}

export const agents = sqliteTable(
  'agents',
  {
    id: text('id').primaryKey(),
    ...owner(),
    handle: text('handle').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    labels: text('labels', { mode: 'json' }).$type<string[]>(),
    metadata: text('metadata', { mode: 'json' }).$type<Record<string, unknown>>(),
    status: text('status', {
      enum: ['active', 'paused'],
    })
      .notNull()
      .default('active'),
    /** Who may write to the agent when no contact rule matches */
    inboundPolicy: text('inbound_policy', { enum: ['allow', 'verified_only', 'rules_only'] }).notNull().default('allow'),
    /** What happens to mail that looks like an attempt to steer the agent: it is only labelled, or kept from the agent until an operator has looked */
    inboundScreening: text('inbound_screening', { enum: ['label', 'hold'] }).notNull().default('label'),
    /** Who the agent may write to, with its own key, when no contact rule matches */
    outboundPolicy: text('outbound_policy', { enum: ['allow', 'approve_new', 'rules_only'] })
      .notNull()
      .default('approve_new'),
    limits: text('limits', { mode: 'json' }).$type<AgentLimits>(),
    /** Whether invited agents on other servers can reach it over A2A */
    a2aEnabled: integer('a2a_enabled', { mode: 'boolean' }).notNull().default(false),
    ...timestamps(),
  },
  (table) => [uniqueIndex('agents_organization_handle_unique').on(table.organizationId, table.handle)],
)

/** Allows or blocks a contact, for one agent or, without an agent, for the whole organization. */
export const contactRules = sqliteTable('contact_rules', {
  id: text('id').primaryKey(),
  ...owner(),
  agentId: text('agent_id'),
  channel: text('channel', { enum: ['email', 'agent', 'slack'] }).notNull().default('email'),
  direction: text('direction', { enum: ['inbound', 'outbound', 'both'] }).notNull().default('both'),
  action: text('action', { enum: ['allow', 'block'] }).notNull(),
  matchType: text('match_type', { enum: ['address', 'domain', 'agent', 'slack'] }).notNull(),
  /** An address, a domain, a Slack user or channel id, or the id of an agent, which survives a new handle */
  match: text('match').notNull(),
  ...timestamps(),
}, (table) => [index('contact_rules_match_idx').on(table.organizationId, table.match)])

/** A message an agent wants to send, waiting for a person to decide. */
export const approvals = sqliteTable('approvals', {
  id: text('id').primaryKey(),
  ...owner(),
  agentId: text('agent_id').notNull(),
  channel: text('channel', { enum: ['email', 'slack'] }).notNull().default('email'),
  /** The mailbox it would be sent from. Not set for Slack */
  inboxId: text('inbox_id'),
  status: text('status', { enum: ['pending', 'approved', 'rejected', 'expired', 'canceled'] }).notNull().default('pending'),
  /** Why it was held */
  why: text('why', { enum: ['new_recipient', 'sender_check_failed', 'sender_not_confirmed', 'outside_workspace', 'secret_found', 'data_in_link'] }).notNull(),
  /** The addresses, or the Slack channel or person, it was held for */
  recipients: text('recipients', { mode: 'json' }).notNull().$type<string[]>(),
  /** The agent's own explanation */
  reason: text('reason'),
  message: text('message', { mode: 'json' }).notNull().$type<HeldMessage>(),
  expiresAt: text('expires_at').notNull(),
  notifiedAt: text('notified_at'),
  decidedAt: text('decided_at'),
  decidedBy: text('decided_by'),
  decisionReason: text('decision_reason'),
  /** The message that was sent, once approved */
  messageId: text('message_id'),
  /** The message with buttons that asks for this decision in Slack */
  slackNotice: text('slack_notice', { mode: 'json' }).$type<{ channel: string; ts: string }>(),
  ...timestamps(),
}, (table) => [index('approvals_organization_status_idx').on(table.organizationId, table.status, table.createdAt),
  index('approvals_organization_created_idx').on(table.organizationId, table.createdAt),
])

/** What the agent asked to send. */
export interface HeldMessage {
  to: string[]
  cc?: string[]
  subject?: string
  html?: string
  text?: string
  inReplyTo?: string
  labels?: string[]
  /** Slack only: the thread, and what people call the channel or person */
  thread?: string
  toName?: string
  /** Files to send along. Their content is kept in `attachments`, under the approval */
  attachments?: AttachmentInfo[]
}

/**
 * A message from a mailbox that is to go out at a later time. It is checked when it is accepted and again when its
 * time has come: by then a rule may have changed, or the address may have bounced.
 */
export const scheduledMessages = sqliteTable('scheduled_messages', {
  id: text('id').primaryKey(),
  ...owner(),
  inboxId: text('inbox_id').notNull(),
  agentId: text('agent_id'),
  message: text('message', { mode: 'json' }).notNull().$type<HeldMessage>(),
  scheduledAt: text('scheduled_at').notNull(),
  /** `held`: when its time came, the policy asked for a person, and it now waits as the approval named here */
  status: text('status', { enum: ['scheduled', 'sent', 'held', 'canceled', 'failed'] }).notNull().default('scheduled'),
  /** The message that was sent */
  messageId: text('message_id'),
  approvalId: text('approval_id'),
  /** Why it was not sent, as the code of the refusal */
  error: text('error'),
  /** Who scheduled it, and whether it was the agent itself: its policy then applies when the time comes */
  actor: text('actor').notNull(),
  asAgent: integer('as_agent', { mode: 'boolean' }).notNull(),
  ...timestamps(),
}, (table) => [index('scheduled_messages_inbox_idx').on(table.organizationId, table.inboxId, table.status, table.scheduledAt)])

/** What is shown of a file: never its content. */
export interface AttachmentInfo {
  id: string
  filename: string
  contentType: string
  size: number
}

/**
 * Files that are sent along with a message. They are kept here from the moment a message is accepted: it may wait in
 * the queue, or for a person to approve it. `content` is cleared some time after sending, and the rest stays.
 */
export const attachments = sqliteTable('attachments', {
  id: text('id').primaryKey(),
  ...owner(),
  /** What the file belongs to: an email of the API, a message of a mailbox, or a message that waits, for approval or for its time */
  ownerType: text('owner_type', { enum: ['email', 'message', 'approval', 'scheduled'] }).notNull(),
  ownerId: text('owner_id').notNull(),
  filename: text('filename').notNull(),
  contentType: text('content_type').notNull(),
  size: integer('size').notNull(),
  sha256: text('sha256').notNull(),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  /** Last, and it has to stay last: SQLite steps through the whole file to reach a column that comes after it */
  content: blob('content', { mode: 'buffer' }),
}, (table) => [index('attachments_owner_idx').on(table.organizationId, table.ownerType, table.ownerId)])

/** An agent on another server that one of ours works with. It may call ours, ours may call it, or both. */
export const outsideAgents = sqliteTable('outside_agents', {
  id: text('id').primaryKey(),
  ...owner(),
  agentId: text('agent_id').notNull(),
  /** What our agent calls it. No agent of the organization has the same handle */
  handle: text('handle').notNull(),
  description: text('description'),
  /** Hash of the key it calls with */
  keyHash: text('key_hash').unique(),
  cardUrl: text('card_url'),
  /** From its card: where to call it, and how */
  endpoint: text('endpoint', { mode: 'json' }).$type<{ url: string; binding: 'JSONRPC' | 'HTTP+JSON'; tenant?: string; keyHeader?: string }>(),
  credential: text('credential'),
  ...timestamps(),
}, (table) => [uniqueIndex('outside_agents_handle_unique').on(table.organizationId, table.agentId, table.handle)])

export const SLACK_NEWS = ['approvals', 'email', 'tasks'] as const

/** The Slack app of an agent. It belongs to the customer; Pigeons holds its credentials, encrypted. */
export const slackApps = sqliteTable('slack_apps', {
  id: text('id').primaryKey(),
  ...owner(),
  agentId: text('agent_id').notNull().unique(),
  status: text('status', { enum: ['creating', 'install_needed', 'connected', 'disconnected'] }).notNull(),
  /** How events arrive: Pigeons connects to Slack, or Slack calls Pigeons */
  mode: text('mode', { enum: ['socket', 'http'] }).notNull(),
  appId: text('app_id'),
  teamId: text('team_id'),
  teamName: text('team_name'),
  enterpriseId: text('enterprise_id'),
  botUserId: text('bot_user_id'),
  clientId: text('client_id'),
  clientSecret: text('client_secret'),
  signingSecret: text('signing_secret'),
  appToken: text('app_token'),
  botToken: text('bot_token'),
  /** Hash of the one-time value that comes back with an installation */
  stateHash: text('state_hash').unique(),
  stateExpiresAt: text('state_expires_at'),
  /** What is posted in Slack, and where */
  notify: text('notify', { mode: 'json' }).$type<{ channel: string; channelName: string; on: Array<(typeof SLACK_NEWS)[number]> }>(),
  /** Who may press the approval buttons */
  approvers: text('approvers', { mode: 'json' }).$type<Array<{ id: string; name: string }>>(),
  /** What went wrong last, in words for the operator */
  error: text('error'),
  ...timestamps(),
})

export const slackMessages = sqliteTable('slack_messages', {
  id: text('id').primaryKey(),
  ...owner(),
  agentId: text('agent_id').notNull(),
  direction: text('direction', { enum: ['inbound', 'outbound'] }).notNull(),
  channel: text('channel').notNull(),
  channelType: text('channel_type', { enum: ['direct', 'group', 'channel'] }).notNull(),
  /** Slack's id of the message within its channel. Not known until a message is sent */
  ts: text('ts'),
  threadTs: text('thread_ts'),
  userId: text('user_id'),
  userName: text('user_name'),
  text: text('text').notNull(),
  /** `member` is someone of the workspace, `stranger` anyone else, `allowed` has a contact rule */
  trust: text('trust', { enum: ['allowed', 'member', 'stranger'] }),
  /** Kept from the agent. True until the sender was checked */
  blocked: integer('blocked', { mode: 'boolean' }).notNull().default(false),
  /** Inbound: `checking`, `new` or `taken`. Outbound: what became of it. `unknown` may have been sent */
  status: text('status', { enum: ['checking', 'new', 'taken', 'sending', 'sent', 'failed', 'unknown'] }).notNull(),
  /** The sender's own id for the message. Sending it again changes nothing */
  messageId: text('message_id'),
  ...timestamps(),
}, (table) => [
  uniqueIndex('slack_messages_ts_unique').on(table.organizationId, table.agentId, table.channel, table.ts),
  uniqueIndex('slack_messages_sender_unique').on(table.organizationId, table.agentId, table.messageId),
  index('slack_messages_agent_idx').on(table.organizationId, table.agentId, table.createdAt),
])

/** The link in an approval email. Only a hash of its token is kept. */
export const approvalLinks = sqliteTable('approval_links', {
  id: text('id').primaryKey(),
  ...owner(),
  tokenHash: text('token_hash').notNull().unique(),
  approvalIds: text('approval_ids', { mode: 'json' }).notNull().$type<string[]>(),
  /** Inbound messages that are held for review, and can be released or dropped with the same link */
  messageIds: text('message_ids', { mode: 'json' }).$type<string[]>(),
  sentTo: text('sent_to').notNull(),
  expiresAt: text('expires_at').notNull(),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
})

export const TASK_STATES = ['submitted', 'working', 'input_required', 'completed', 'failed', 'rejected', 'canceled'] as const
export type TaskState = (typeof TASK_STATES)[number]

/** Work one agent gives another of the same organization. The states are those of the A2A protocol. */
export const tasks = sqliteTable('tasks', {
  id: text('id').primaryKey(),
  ...owner(),
  /** Groups a task with its follow-ups */
  contextId: text('context_id').notNull(),
  fromAgentId: text('from_agent_id').notNull(),
  toAgentId: text('to_agent_id').notNull(),
  state: text('state', { enum: TASK_STATES }).notNull().default('submitted'),
  /** The start of the request, for lists */
  summary: text('summary').notNull(),
  /** For a task given to an agent on another server: its ids there, and what was last heard about it */
  remoteTaskId: text('remote_task_id'),
  remoteContextId: text('remote_context_id'),
  remoteStamp: text('remote_stamp'),
  ...timestamps(),
}, (table) => [
  index('tasks_to_idx').on(table.organizationId, table.toAgentId, table.state, table.createdAt),
  index('tasks_from_idx').on(table.organizationId, table.fromAgentId, table.createdAt),
  index('tasks_organization_created_idx').on(table.organizationId, table.createdAt),
  index('tasks_context_idx').on(table.organizationId, table.contextId),
])

export const taskMessages = sqliteTable('task_messages', {
  id: text('id').primaryKey(),
  ...owner(),
  taskId: text('task_id').notNull(),
  agentId: text('agent_id').notNull(),
  /** The sender's own id for the message. Sending it again changes nothing */
  messageId: text('message_id'),
  text: text('text'),
  data: text('data', { mode: 'json' }).$type<Record<string, unknown>>(),
  /** The state this message moved the task to */
  state: text('state', { enum: TASK_STATES }),
  /** For a message to an agent on another server */
  delivery: text('delivery', { enum: ['pending', 'sending', 'sent'] }),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [
  index('task_messages_task_idx').on(table.organizationId, table.taskId, table.createdAt),
  uniqueIndex('task_messages_sender_unique').on(table.organizationId, table.agentId, table.messageId),
])

/** Who did what and why it was allowed or stopped. Never holds message text. */
export const auditLog = sqliteTable('audit_log', {
  id: text('id').primaryKey(),
  ...owner(),
  /** `key:<id>`, `person:<email>` or `system` */
  actor: text('actor').notNull(),
  action: text('action').notNull(),
  agentId: text('agent_id'),
  target: text('target'),
  detail: text('detail', { mode: 'json' }).$type<Record<string, unknown>>(),
  createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
}, (table) => [index('audit_log_organization_created_idx').on(table.organizationId, table.createdAt)])

export const apiKeys = sqliteTable('api_keys', {
  id: text('id').primaryKey(),
  ...owner(),
  /** `admin` keys act on the organization within their scopes, `agent` keys act as one agent */
  kind: text('kind', {
    enum: ['admin', 'agent'],
  })
    .notNull()
    .default('admin'),
  agentId: text('agent_id'),
  name: text('name').notNull(),
  prefix: text('prefix').notNull(),
  hash: text('hash').notNull(),
  scopes: text('scopes', { mode: 'json' }).$type<string[]>(),
  /** Reads, and changes nothing: every request other than GET is refused */
  readOnly: integer('read_only', { mode: 'boolean' }).notNull().default(false),
  expiresAt: text('expires_at'),
  lastUsedAt: text('last_used_at'),
  ...timestamps(),
}, (table) => [
  index('api_keys_hash_idx').on(table.hash),
  index('api_keys_organization_idx').on(table.organizationId),
])

export const emails = sqliteTable('emails', {
  id: text('id').primaryKey(),
  ...owner(),
  from: text('from').notNull(),
  to: text('to', { mode: 'json' }).notNull().$type<string[]>(),
  cc: text('cc', { mode: 'json' }).$type<string[]>(),
  bcc: text('bcc', { mode: 'json' }).$type<string[]>(),
  subject: text('subject').notNull(),
  html: text('html'),
  text: text('text'),
  templateId: text('template_id'),
  templateData: text('template_data', { mode: 'json' }).$type<Record<string, unknown>>(),
  status: text('status', {
    enum: ['queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'failed'],
  })
    .notNull()
    .default('queued'),
  sesMessageId: text('ses_message_id'),
  inboxId: text('inbox_id'),
  threadId: text('thread_id'),
  headers: text('headers', { mode: 'json' }).$type<Record<string, string>>(),
  /** The files sent along, without their content */
  attachments: text('attachments', { mode: 'json' }).$type<AttachmentInfo[]>(),
  tags: text('tags', { mode: 'json' }).$type<string[]>(),
  trackOpens: integer('track_opens', { mode: 'boolean' }).notNull().default(false),
  openCount: integer('open_count').notNull().default(0),
  firstOpenedAt: text('first_opened_at'),
  lastOpenedAt: text('last_opened_at'),
  idempotencyKey: text('idempotency_key'),
  scheduledAt: text('scheduled_at'),
  ...timestamps(),
}, (table) => [
  index('emails_organization_created_idx').on(table.organizationId, table.createdAt),
  index('emails_ses_message_idx').on(table.sesMessageId),
])

export const domains = sqliteTable('domains', {
  id: text('id').primaryKey(),
  ...owner(),
  domain: text('domain').notNull().unique(),
  verificationStatus: text('verification_status', {
    enum: ['pending', 'verified', 'failed'],
  })
    .notNull()
    .default('pending'),
  dkimTokens: text('dkim_tokens', { mode: 'json' }).$type<string[]>(),
  spfVerified: integer('spf_verified', { mode: 'boolean' }).notNull().default(false),
  dmarcVerified: integer('dmarc_verified', { mode: 'boolean' }).notNull().default(false),
  region: text('region').notNull(),
  capabilities: text('capabilities', { mode: 'json' })
    .notNull()
    .$type<{ sending: boolean; receiving: boolean }>()
    .$defaultFn(() => ({ sending: true, receiving: false })),
  records: text('records', { mode: 'json' }).$type<
    Array<{
      type: string
      name: string
      value: string
      ttl: number
      status: string
      purpose: string
    }>
  >(),
  ...timestamps(),
}, (table) => [
  index('domains_organization_idx').on(table.organizationId),
])

export const jobs = sqliteTable('jobs', {
  id: text('id').primaryKey(),
  ...owner(),
  type: text('type').notNull(),
  payload: text('payload', { mode: 'json' }).notNull().$type<Record<string, unknown>>(),
  status: text('status', {
    enum: ['pending', 'running', 'completed', 'failed', 'dead'],
  })
    .notNull()
    .default('pending'),
  runAt: text('run_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  startedAt: text('started_at'),
  completedAt: text('completed_at'),
  attempts: integer('attempts').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(3),
  lastError: text('last_error'),
  ...timestamps(),
}, (table) => [
  index('jobs_due_idx').on(table.status, table.runAt),
  index('jobs_type_idx').on(table.organizationId, table.type, table.status),
  index('jobs_completed_idx').on(table.completedAt),
])

export const templates = sqliteTable('templates', {
  id: text('id').primaryKey(),
  ...owner(),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  sampleData: text('sample_data', { mode: 'json' }).$type<Record<string, unknown>>(),
  version: integer('version').notNull().default(1),
  ...timestamps(),
}, (table) => [uniqueIndex('templates_organization_slug_unique').on(table.organizationId, table.slug)])

export const contacts = sqliteTable('contacts', {
  id: text('id').primaryKey(),
  ...owner(),
  email: text('email').notNull(),
  firstName: text('first_name'),
  lastName: text('last_name'),
  tags: text('tags', { mode: 'json' }).$type<string[]>(),
  properties: text('properties', { mode: 'json' }).$type<Record<string, unknown>>(),
  unsubscribed: integer('unsubscribed', { mode: 'boolean' }).notNull().default(false),
  unsubscribedAt: text('unsubscribed_at'),
  unsubscribedTopics: text('unsubscribed_topics', { mode: 'json' }).$type<string[]>(),
  bounced: integer('bounced', { mode: 'boolean' }).notNull().default(false),
  bouncedAt: text('bounced_at'),
  complained: integer('complained', { mode: 'boolean' }).notNull().default(false),
  complainedAt: text('complained_at'),
  unsubscribeToken: text('unsubscribe_token').unique(),
  ...timestamps(),
}, (table) => [uniqueIndex('contacts_organization_email_unique').on(table.organizationId, table.email),
  index('contacts_organization_created_idx').on(table.organizationId, table.createdAt),
])

export const inboxes = sqliteTable('inboxes', {
  id: text('id').primaryKey(),
  ...owner(),
  name: text('name').notNull(),
  emailAddress: text('email_address').notNull().unique(),
  description: text('description'),
  webhookUrl: text('webhook_url'),
  metadata: text('metadata', { mode: 'json' }).$type<Record<string, unknown>>(),
  autoReplyEnabled: integer('auto_reply_enabled', { mode: 'boolean' }).notNull().default(false),
  status: text('status', {
    enum: ['active', 'paused', 'archived'],
  })
    .notNull()
    .default('active'),
  labels: text('labels', { mode: 'json' }).$type<string[]>(),
  catchAll: integer('catch_all', { mode: 'boolean' }).notNull().default(false),
  apiKeyId: text('api_key_id'),
  /** The agent this is the mailbox of. An agent has at most one */
  agentId: text('agent_id').unique(),
  ...timestamps(),
}, (table) => [
  index('inboxes_organization_idx').on(table.organizationId, table.createdAt),
])

export const threads = sqliteTable('threads', {
  id: text('id').primaryKey(),
  ...owner(),
  inboxId: text('inbox_id').notNull(),
  subject: text('subject'),
  /** The subject without "Re:" and the like, by which an answer finds its conversation, see services/threading.ts */
  subjectKey: text('subject_key'),
  lastMessageAt: text('last_message_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  messageCount: integer('message_count').notNull().default(0),
  participants: text('participants', { mode: 'json' }).$type<
    Array<{ email: string; name?: string }>
  >(),
  status: text('status', {
    enum: ['open', 'closed', 'snoozed'],
  })
    .notNull()
    .default('open'),
  metadata: text('metadata', { mode: 'json' }).$type<Record<string, unknown>>(),
  ...timestamps(),
}, (table) => [
  index('threads_inbox_idx').on(table.organizationId, table.inboxId, table.lastMessageAt),
  index('threads_subject_idx').on(table.organizationId, table.inboxId, table.subjectKey),
])

export const inboxMessages = sqliteTable('inbox_messages', {
  id: text('id').primaryKey(),
  ...owner(),
  inboxId: text('inbox_id').notNull(),
  direction: text('direction', {
    enum: ['inbound', 'outbound'],
  }).notNull(),
  from: text('from').notNull(),
  to: text('to', { mode: 'json' }).notNull().$type<string[]>(),
  cc: text('cc', { mode: 'json' }).$type<string[]>(),
  subject: text('subject'),
  html: text('html'),
  text: text('text'),
  extractedHtml: text('extracted_html'),
  extractedText: text('extracted_text'),
  threadId: text('thread_id'),
  messageId: text('message_id'),
  inReplyTo: text('in_reply_to'),
  references: text('references', { mode: 'json' }).$type<string[]>(),
  sesMessageId: text('ses_message_id'),
  /** A received file has no id: it is found by its place in this list, inside the original message. A sent one has */
  attachments: text('attachments', { mode: 'json' }).$type<
    Array<{
      id?: string
      filename: string
      contentType: string
      size: number
      s3Key?: string
    }>
  >(),
  rawMimePath: text('raw_mime_path'),
  labels: text('labels', { mode: 'json' }).$type<string[]>(),
  headers: text('headers', { mode: 'json' }).$type<Record<string, string>>(),
  authentication: text('authentication', { mode: 'json' }).$type<MessageAuthentication>(),
  /** How far an inbound sender can be trusted, see services/policy.ts */
  trust: text('trust', { enum: ['allowed', 'known', 'stranger', 'unverified'] }),
  /** Things worth knowing before acting on the message, such as text a person would not see */
  warnings: text('warnings', { mode: 'json' }).$type<string[]>(),
  /** Sent by a program: an out-of-office reply, a bounce or a mailing list */
  automatic: integer('automatic', { mode: 'boolean' }).notNull().default(false),
  /** When an agent took a received message to deal with it. Until then it is new, and a waiting agent is given it */
  takenAt: text('taken_at'),
  /** Stopped by a contact rule. Kept for the operator and never shown to the agent */
  blocked: integer('blocked', { mode: 'boolean' }).notNull().default(false),
  /**
   * Set for mail that screening kept from the agent: `pending` until an operator releases or drops it. While it is
   * not released the message is `blocked` as well, so everything that hides blocked mail from an agent hides it too.
   */
  review: text('review', { enum: ['pending', 'released', 'dropped'] }),
  reviewedAt: text('reviewed_at'),
  reviewedBy: text('reviewed_by'),
  reviewNotifiedAt: text('review_notified_at'),
  /** The address the sending server gave (MAIL FROM). It can differ from `from`, which is what the message says about itself */
  envelopeFrom: text('envelope_from'),
  /** What became of a message that was sent, as far as SES reported it */
  deliveryStatus: text('delivery_status', { enum: ['delivered', 'bounced', 'complained'] }),
  deliveryUpdatedAt: text('delivery_updated_at'),
  /** The recipients that did not get it, or that marked it as spam */
  failedRecipients: text('failed_recipients', { mode: 'json' }).$type<string[]>(),
  ...timestamps(),
}, (table) => [
  // Every condition a query has on equal values comes first, then what it is sorted by. SQLite takes the index with the
  // most equal values, and one that knows only the mailbox would make it read the whole mailbox
  index('inbox_messages_inbox_idx').on(table.organizationId, table.inboxId, table.createdAt),
  index('inbox_messages_new_idx').on(table.organizationId, table.inboxId, table.direction, table.takenAt, table.createdAt),
  index('inbox_messages_thread_idx').on(table.organizationId, table.inboxId, table.threadId, table.createdAt),
  index('inbox_messages_message_id_idx').on(table.organizationId, table.inboxId, table.messageId),
  index('inbox_messages_ses_message_idx').on(table.sesMessageId, table.organizationId, table.inboxId, table.direction),
])

/**
 * Who a mailbox wrote to and heard from, one row for each address of each message. Before every message that goes out,
 * and for every one that comes in, the server asks whether it knows someone. Triggers keep it, see migration 0020:
 * nothing else writes to it.
 */
export const messagePeople = sqliteTable(
  'message_people',
  {
    ...owner(),
    inboxId: text('inbox_id').notNull(),
    /** In lower case */
    address: text('address').notNull(),
    /** `to` for an address we wrote to, `from` for the sender of a received message, `named` for whoever else is on it */
    kind: text('kind', { enum: ['to', 'from', 'named'] }).notNull(),
    createdAt: text('created_at').notNull(),
    messageId: text('message_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.organizationId, table.inboxId, table.address, table.kind, table.createdAt, table.messageId] }),
    index('message_people_message_idx').on(table.messageId),
  ],
)

/**
 * Addresses an organization no longer writes to: they do not exist (a hard bounce), their owner marked a message as
 * spam, or an operator added them. Every way of sending email refuses them, see services/sending.ts.
 */
export const suppressions = sqliteTable(
  'suppressions',
  {
    id: text('id').primaryKey(),
    ...owner(),
    address: text('address').notNull(),
    reason: text('reason', { enum: ['bounce', 'complaint', 'manual'] }).notNull(),
    /** What SES said about a bounce, or a note of the operator */
    detail: text('detail'),
    createdAt: text('created_at').notNull().$defaultFn(() => new Date().toISOString()),
  },
  (table) => [uniqueIndex('suppressions_organization_address_unique').on(table.organizationId, table.address)],
)

/** What an organization sent on one day, and what came back. The daily limit and the pause for bad rates read these. */
export const sendingCounters = sqliteTable(
  'sending_counters',
  {
    ...owner(),
    /** UTC day, as 2026-12-29 */
    day: text('day').notNull(),
    period: integer('period').notNull().default(0),
    recipients: integer('recipients').notNull().default(0),
    /** Those of them outside the organization's own domains */
    outside: integer('outside').notNull().default(0),
    bounces: integer('bounces').notNull().default(0),
    complaints: integer('complaints').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.organizationId, table.day, table.period] })],
)

export const webhooks = sqliteTable('webhooks', {
  id: text('id').primaryKey(),
  ...owner(),
  /** Only hear about this agent */
  agentId: text('agent_id'),
  /** Set when this is the webhookUrl of an inbox */
  inboxId: text('inbox_id').unique(),
  url: text('url').notNull(),
  events: text('events', { mode: 'json' }).notNull().$type<string[]>(),
  secret: text('secret').notNull(),
  /** The secret before the last change. Deliveries are signed with it too until the time below, so a receiver can be moved over without missing any */
  previousSecret: text('previous_secret'),
  previousSecretExpiresAt: text('previous_secret_expires_at'),
  status: text('status', {
    enum: ['active', 'disabled'],
  })
    .notNull()
    .default('active'),
  /** Failures since the last delivery that arrived, and when the first of them was */
  failureCount: integer('failure_count').notNull().default(0),
  failingSince: text('failing_since'),
  /** While the receiver is down, only now and then a delivery is tried. The others wait until then */
  nextTryAt: text('next_try_at'),
  lastTriggeredAt: text('last_triggered_at'),
  ...timestamps(),
}, (table) => [
  index('webhooks_organization_idx').on(table.organizationId),
])

export const webhookDeliveries = sqliteTable('webhook_deliveries', {
  id: text('id').primaryKey(),
  ...owner(),
  webhookId: text('webhook_id').notNull(),
  eventType: text('event_type').notNull(),
  payload: text('payload', { mode: 'json' }).notNull().$type<Record<string, unknown>>(),
  responseStatus: integer('response_status'),
  responseBody: text('response_body'),
  attempts: integer('attempts').notNull().default(0),
  nextRetryAt: text('next_retry_at'),
  createdAt: text('created_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
}, (table) => [
  index('webhook_deliveries_webhook_idx').on(table.organizationId, table.webhookId, table.createdAt),
  index('webhook_deliveries_created_idx').on(table.createdAt),
])

export const subscriptionTopics = sqliteTable('subscription_topics', {
  id: text('id').primaryKey(),
  ...owner(),
  name: text('name').notNull(),
  description: text('description'),
  ...timestamps(),
}, (table) => [uniqueIndex('subscription_topics_organization_name_unique').on(table.organizationId, table.name)])

export const campaigns = sqliteTable('campaigns', {
  id: text('id').primaryKey(),
  ...owner(),
  name: text('name').notNull(),
  subject: text('subject'),
  topicId: text('topic_id'),
  templateId: text('template_id'),
  templateData: text('template_data', { mode: 'json' }).$type<Record<string, unknown>>(),
  fromName: text('from_name'),
  fromEmail: text('from_email'),
  audienceFilter: text('audience_filter', { mode: 'json' }).$type<Record<string, unknown>>(),
  status: text('status', {
    enum: ['draft', 'scheduled', 'sending', 'paused', 'sent', 'cancelled'],
  })
    .notNull()
    .default('draft'),
  scheduledAt: text('scheduled_at'),
  startedAt: text('started_at'),
  completedAt: text('completed_at'),
  stats: text('stats', { mode: 'json' })
    .notNull()
    .$type<{ total: number; sent: number; delivered: number; opened: number; bounced: number; complained: number; failed: number }>()
    .$defaultFn(() => ({ total: 0, sent: 0, delivered: 0, opened: 0, bounced: 0, complained: 0, failed: 0 })),
  ...timestamps(),
}, (table) => [
  index('campaigns_organization_idx').on(table.organizationId, table.createdAt),
])

export const sequences = sqliteTable('sequences', {
  id: text('id').primaryKey(),
  ...owner(),
  name: text('name').notNull(),
  trigger: text('trigger', { mode: 'json' }).$type<{ event: string; filter?: Record<string, unknown> }>(),
  status: text('status', {
    enum: ['draft', 'active', 'paused', 'archived'],
  })
    .notNull()
    .default('draft'),
  stats: text('stats', { mode: 'json' })
    .notNull()
    .$type<{ enrolled: number; completed: number; exited: number; active: number }>()
    .$defaultFn(() => ({ enrolled: 0, completed: 0, exited: 0, active: 0 })),
  ...timestamps(),
}, (table) => [
  index('sequences_organization_idx').on(table.organizationId, table.createdAt),
])

export const sequenceSteps = sqliteTable('sequence_steps', {
  id: text('id').primaryKey(),
  ...owner(),
  sequenceId: text('sequence_id').notNull(),
  position: integer('position').notNull(),
  type: text('type', {
    enum: ['email', 'delay', 'condition'],
  }).notNull(),
  topicId: text('topic_id'),
  templateId: text('template_id'),
  templateData: text('template_data', { mode: 'json' }).$type<Record<string, unknown>>(),
  subject: text('subject'),
  delayDuration: text('delay_duration'),
  condition: text('condition', { mode: 'json' }).$type<Record<string, unknown>>(),
  stats: text('stats', { mode: 'json' })
    .notNull()
    .$type<{ sent: number; delivered: number; opened: number; bounced: number; complained: number }>()
    .$defaultFn(() => ({ sent: 0, delivered: 0, opened: 0, bounced: 0, complained: 0 })),
  ...timestamps(),
}, (table) => [
  index('sequence_steps_sequence_idx').on(table.organizationId, table.sequenceId, table.position),
])

export const sequenceEnrollments = sqliteTable('sequence_enrollments', {
  id: text('id').primaryKey(),
  ...owner(),
  sequenceId: text('sequence_id').notNull(),
  contactId: text('contact_id').notNull(),
  currentStepId: text('current_step_id'),
  status: text('status', {
    enum: ['active', 'completed', 'exited', 'failed'],
  })
    .notNull()
    .default('active'),
  enrolledAt: text('enrolled_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  completedAt: text('completed_at'),
  ...timestamps(),
}, (table) => [
  index('sequence_enrollments_sequence_idx').on(table.organizationId, table.sequenceId, table.status, table.enrolledAt),
  index('sequence_enrollments_contact_idx').on(table.organizationId, table.contactId),
])

export const idempotencyKeys = sqliteTable('idempotency_keys', {
  key: text('key').primaryKey(),
  ...owner(),
  response: text('response', { mode: 'json' }).notNull().$type<unknown>(),
  requestHash: text('request_hash'),
  statusCode: integer('status_code').notNull(),
  createdAt: text('created_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  expiresAt: text('expires_at').notNull(),
}, (table) => [
  index('idempotency_keys_expires_idx').on(table.expiresAt),
])
