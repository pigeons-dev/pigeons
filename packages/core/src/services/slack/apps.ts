import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { and, eq, gt, ne } from 'drizzle-orm'
import type { InferSelectModel } from 'drizzle-orm'
import { organizations, slackApps, SLACK_NEWS, type agents } from '../../db/schema.js'
import { inOrganization } from '../../db/scope.js'
import { audit } from '../audit.js'
import { fireWebhooks } from '../webhook-service.js'
import { hashApiKey } from '../../utils/crypto.js'
import { ConflictError, NotFoundError, UnprocessableError, ValidationError } from '../../utils/errors.js'
import { generateId } from '../../utils/id.js'
import { decryptSecret, encryptSecret, encryptionEnabled } from '../../utils/secret-box.js'
import { isGone, slackClient, slackError } from './client.js'
import { findChannel, findPerson } from './directory.js'
import type { DB } from '../../db/index.js'
import type { Config } from '../../config.js'

export type SlackApp = InferSelectModel<typeof slackApps>
type Agent = Pick<InferSelectModel<typeof agents>, 'id' | 'handle' | 'name' | 'description'>
type Secret = 'clientSecret' | 'signingSecret' | 'appToken' | 'botToken'
const SECRETS: Secret[] = ['clientSecret', 'signingSecret', 'appToken', 'botToken']

/** Tells the Socket Mode connections that an app was connected or removed. */
export const slackChanges = new EventEmitter()

const SCOPES = [
  'app_mentions:read', 'assistant:write', 'channels:history', 'channels:read', 'chat:write', 'groups:history', 'groups:read',
  'im:history', 'im:read', 'im:write', 'mpim:history', 'mpim:read', 'users:read',
]
const EVENTS = [
  'app_context_changed', 'app_home_opened', 'app_mention', 'app_uninstalled', 'message.channels', 'message.groups', 'message.im',
  'message.mpim', 'tokens_revoked',
]
const STATE_HOURS = 24

const context = (id: string, field: Secret) => `slack:${id}:${field}`
export const seal = (id: string, field: Secret, value: string) => encryptSecret(value, context(id, field))
export function open(app: SlackApp, field: Secret): string {
  const stored = app[field]
  if (!stored) throw new UnprocessableError('This Slack app is not fully connected', 'slack_not_connected')
  return decryptSecret(stored, context(app.id, field)).value
}

/** Stores every Slack credential under the current encryption key. Runs at startup, like the one for webhooks. */
export async function encryptStoredSlackSecrets(db: DB): Promise<{ updated: number; unreadable: number }> {
  const result = { updated: 0, unreadable: 0 }
  // cross-organization: the encryption key is the server's, so every stored secret is moved to it
  for (const app of await db.select().from(slackApps)) {
    for (const field of SECRETS) {
      const stored = app[field]
      if (!stored) continue
      try {
        const { value, stale } = decryptSecret(stored, context(app.id, field))
        if (!stale) continue
        await db.update(slackApps).set({ [field]: seal(app.id, field, value) }).where(inOrganization(slackApps, app.organizationId, eq(slackApps.id, app.id)))
        result.updated++
      } catch {
        result.unreadable++
      }
    }
  }
  return result
}

const httpsBase = (config: Pick<Config, 'baseUrl'>) =>
  config.baseUrl?.toLowerCase().startsWith('https://') ? config.baseUrl.replace(/\/+$/, '') : null
const eventsUrl = (base: string, id: string) => `${base}/v1/slack/events/${id}`
const callbackUrl = (base: string) => `${base}/v1/slack/oauth`

/** The description of the app that Slack creates. */
export function manifestFor(agent: Agent, app: { id: string; mode: SlackApp['mode'] }, base: string | null) {
  const url = app.mode === 'http' && base ? { request_url: eventsUrl(base, app.id) } : {}
  const about = agent.description?.trim() || `The agent ${agent.handle}`
  return {
    display_information: { name: agent.name.slice(0, 35), description: about.slice(0, 140), background_color: '#656ee8' },
    features: {
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      agent_view: { agent_description: about.slice(0, 300) },
      bot_user: { display_name: agent.name.slice(0, 80), always_online: true },
    },
    oauth_config: { ...(app.mode === 'http' && base ? { redirect_urls: [callbackUrl(base)] } : {}), scopes: { bot: SCOPES } },
    settings: {
      event_subscriptions: { ...url, bot_events: EVENTS },
      interactivity: { is_enabled: true, ...url },
      org_deploy_enabled: false,
      socket_mode_enabled: app.mode === 'socket',
      token_rotation_enabled: false,
    },
  }
}

/** What people may see of an app. Never a credential. */
export function presentApp(app: SlackApp, installUrl?: string) {
  const { id, status, mode, appId, teamId, teamName, botUserId, notify, approvers, error, createdAt, updatedAt } = app
  return {
    id, status, mode, appId, botUserId, team: teamId ? { id: teamId, name: teamName } : null,
    notify, approvers: approvers ?? [], error, createdAt, updatedAt, ...(installUrl ? { installUrl } : {}),
  }
}

export async function findApp(db: DB, organizationId: string, agentId: string): Promise<SlackApp | undefined> {
  const [app] = await db.select().from(slackApps).where(inOrganization(slackApps, organizationId, eq(slackApps.agentId, agentId))).limit(1)
  return app
}

export async function getApp(db: DB, organizationId: string, agent: Pick<Agent, 'id' | 'handle'>): Promise<SlackApp> {
  const app = await findApp(db, organizationId, agent.id)
  if (!app) throw new NotFoundError('Slack app of agent', agent.handle)
  return app
}

/** The app of an agent that can send and receive now. */
export async function connectedApp(db: DB, organizationId: string, agentId: string): Promise<SlackApp> {
  const app = await findApp(db, organizationId, agentId)
  if (app?.status !== 'connected') throw new UnprocessableError('This agent is not connected to Slack', 'slack_not_connected')
  return app
}

async function change(db: DB, app: SlackApp, values: Partial<SlackApp>): Promise<SlackApp> {
  const [updated] = await db.update(slackApps).set(values).where(inOrganization(slackApps, app.organizationId, eq(slackApps.id, app.id))).returning()
  if (!updated) throw new NotFoundError('Slack app', app.id)
  slackChanges.emit('change')
  return updated
}

/** The link a person opens to install the app. With a public address the installation then finishes by itself. */
async function installLink(db: DB, config: Config, app: SlackApp): Promise<string> {
  const base = httpsBase(config)
  if (app.mode !== 'http' || !base || !app.clientId) return `https://api.slack.com/apps/${app.appId}/oauth`
  const state = randomBytes(32).toString('base64url')
  await db
    .update(slackApps)
    .set({ stateHash: hashApiKey(state), stateExpiresAt: new Date(Date.now() + STATE_HOURS * 3_600_000).toISOString() })
    .where(inOrganization(slackApps, app.organizationId, eq(slackApps.id, app.id)))
  const query = new URLSearchParams({ client_id: app.clientId, scope: SCOPES.join(','), redirect_uri: callbackUrl(base), state })
  return `https://slack.com/oauth/v2/authorize?${query}`
}

export interface ConnectInput {
  /** Slack's app configuration token. Used once to create the app, and never stored */
  configToken?: string
  mode?: 'socket' | 'http'
  /** For an app that exists already */
  botToken?: string
  appToken?: string
  signingSecret?: string
}

const CREATE_ERRORS: Record<string, string> = {
  invalid_auth: 'Slack does not accept this configuration token. It may be older than 12 hours',
  token_expired: 'This configuration token has expired. Create a new one, they last 12 hours',
  token_revoked: 'This configuration token was revoked. Create a new one',
  not_allowed_token_type: 'This is not an app configuration token. It starts with xoxe.xoxp-',
  ratelimited: 'Slack creates about one app a minute. Try again shortly',
}

export async function connectSlack(db: DB, config: Config, organizationId: string, agent: Agent, input: ConnectInput, actor: string) {
  if (!encryptionEnabled()) {
    throw new UnprocessableError('Slack credentials are only stored encrypted. Set PIGEONS_ENCRYPTION_KEY first', 'encryption_required')
  }
  const base = httpsBase(config)
  const mode = input.mode ?? (input.appToken ? 'socket' : base ? 'http' : 'socket')
  if (mode === 'http' && !base) throw new UnprocessableError('Slack can only call an https address. Set PIGEONS_BASE_URL, or use socket mode', 'base_url_required')
  if (!input.configToken && !input.botToken) throw new ValidationError('Give a configToken to create an app, or the botToken of an app you have')
  if (!input.configToken && !(mode === 'socket' ? input.appToken : input.signingSecret)) {
    throw new ValidationError(mode === 'socket' ? 'Socket mode also needs the appToken' : 'The signingSecret of the app is needed too')
  }

  const existing = await findApp(db, organizationId, agent.id)
  if (existing?.status === 'connected') throw new ConflictError('This agent is already connected to Slack. Disconnect it first', 'slack_connected')
  if (existing) await db.delete(slackApps).where(inOrganization(slackApps, organizationId, eq(slackApps.id, existing.id)))

  const id = generateId('slackApp')
  const [created] = await db.insert(slackApps).values({ id, organizationId, agentId: agent.id, status: 'creating', mode }).returning()
  let app = created
  try {
    if (input.configToken) {
      const reply = (await slackClient(input.configToken).apps.manifest.create({
        manifest: manifestFor(agent, app, base) as never,
        ...(mode === 'socket' ? { generate_app_token: true } : {}),
      } as never)) as { app_id: string; app_token?: string; credentials: { client_id: string; client_secret: string; signing_secret: string } }
      app = await change(db, app, {
        status: 'install_needed',
        appId: reply.app_id,
        clientId: reply.credentials.client_id,
        clientSecret: seal(id, 'clientSecret', reply.credentials.client_secret),
        signingSecret: seal(id, 'signingSecret', reply.credentials.signing_secret),
        appToken: reply.app_token ? seal(id, 'appToken', reply.app_token) : null,
      })
    } else {
      app = await addTokens(db, app, input)
    }
  } catch (err) {
    await db.delete(slackApps).where(inOrganization(slackApps, organizationId, eq(slackApps.id, id)))
    const error = slackError(err)
    if (!error) throw err
    const details = (err as { data?: { errors?: Array<{ message: string; pointer?: string }> } }).data?.errors
    const why = details?.map(({ message, pointer }) => `${message}${pointer ? ` (${pointer})` : ''}`).join('; ')
    throw new UnprocessableError(CREATE_ERRORS[error] ?? `Slack could not create the app: ${error}${why ? `: ${why}` : ''}`, 'slack_refused')
  }
  await audit(db, organizationId, { actor, action: 'slack.app_created', agentId: agent.id, target: app.appId, detail: { mode } })
  return presentApp(app, app.status === 'connected' ? undefined : await installLink(db, config, app))
}

/** Checks a bot token with Slack and learns which workspace and app it belongs to. */
async function whoIs(botToken: string) {
  const client = slackClient(botToken)
  try {
    const me = await client.auth.test()
    const { bot } = await client.bots.info({ bot: me.bot_id! })
    return { teamId: me.team_id!, teamName: me.team ?? null, enterpriseId: me.enterprise_id ?? null, botUserId: me.user_id!, appId: bot?.app_id ?? null }
  } catch (err) {
    const error = slackError(err)
    if (!error) throw err
    throw new UnprocessableError(
      error === 'missing_scope' ? 'The bot token lacks a permission. The app needs users:read' : `Slack does not accept the bot token: ${error}`,
      'slack_refused',
    )
  }
}

async function addTokens(db: DB, app: SlackApp, tokens: Pick<ConnectInput, 'botToken' | 'appToken' | 'signingSecret'>): Promise<SlackApp> {
  const values: Partial<SlackApp> = {}
  if (tokens.appToken) values.appToken = seal(app.id, 'appToken', tokens.appToken)
  if (tokens.signingSecret) values.signingSecret = seal(app.id, 'signingSecret', tokens.signingSecret)
  if (tokens.botToken) {
    const { appId, ...found } = await whoIs(tokens.botToken)
    if (app.appId && appId !== app.appId) throw new UnprocessableError('This bot token belongs to a different Slack app', 'slack_refused')
    Object.assign(values, found, { appId, botToken: seal(app.id, 'botToken', tokens.botToken), status: 'connected', error: null })
  }
  if (app.mode === 'socket' && !app.appToken && !values.appToken) {
    throw new UnprocessableError('Slack gave no token for Socket Mode. Create one under Basic Information with the scope connections:write, and send it as appToken', 'app_token_needed')
  }
  return change(db, app, values)
}

export async function setTokens(db: DB, organizationId: string, agent: Agent, tokens: Pick<ConnectInput, 'botToken' | 'appToken' | 'signingSecret'>, actor: string) {
  const app = await addTokens(db, await getApp(db, organizationId, agent), tokens)
  await audit(db, organizationId, { actor, action: 'slack.connected', agentId: agent.id, target: app.teamName })
  return presentApp(app)
}

export async function newInstallLink(db: DB, config: Config, organizationId: string, agent: Agent) {
  const app = await getApp(db, organizationId, agent)
  return presentApp(app, app.status === 'connected' ? undefined : await installLink(db, config, app))
}

/** Slack sends the browser of the person who installed the app here. The state, made for this app, says which one. */
export async function finishInstall(db: DB, config: Config, state: string, code: string): Promise<{ teamName: string | null } | null> {
  const base = httpsBase(config)
  if (!base) return null
  // cross-organization: the state in the address is the proof, and it belongs to one app
  const [app] = await db.select().from(slackApps).where(and(eq(slackApps.stateHash, hashApiKey(state)), gt(slackApps.stateExpiresAt, new Date().toISOString()))).limit(1)
  if (!app) return null
  // It works once, so it is gone before Slack is asked
  await change(db, app, { stateHash: null, stateExpiresAt: null })
  const reply = await slackClient().oauth.v2.access({
    client_id: app.clientId!, client_secret: open(app, 'clientSecret'), code, redirect_uri: callbackUrl(base),
  })
  if (reply.app_id !== app.appId || !reply.access_token) throw new UnprocessableError('Slack answered for a different app', 'slack_refused')
  const connected = await addTokens(db, app, { botToken: reply.access_token })
  await audit(db, app.organizationId, { actor: 'system', action: 'slack.connected', agentId: app.agentId, target: connected.teamName })
  return { teamName: connected.teamName }
}

export interface NotifyInput {
  channel?: string | null
  on?: Array<(typeof SLACK_NEWS)[number]>
  approvers?: string[]
}

/** Chooses where news and approval buttons are posted, and who may press them. */
export async function setNotify(db: DB, organizationId: string, agent: Agent, input: NotifyInput, actor: string) {
  const app = await connectedApp(db, organizationId, agent.id)
  const client = slackClient(open(app, 'botToken'))
  const values: Partial<SlackApp> = {}
  if (input.approvers) {
    const people = []
    for (const who of input.approvers) {
      const person = await findPerson(client, app, who)
      if (person.outside || person.bot) throw new ValidationError(`${person.name} is not a member of this workspace, so they cannot approve`, 'not_a_member')
      people.push({ id: person.id, name: person.name })
    }
    values.approvers = people
  }
  if (input.channel === null) values.notify = null
  else if (input.channel || input.on) {
    const target = input.channel ?? app.notify?.channel
    if (!target) throw new ValidationError('Say which channel to post in')
    const channel = await findChannel(client, target)
    if (channel.type !== 'channel') throw new ValidationError('Choose a channel, not a direct message')
    // Approvals and news show who writes to the agent and what it wants to say
    if (channel.outside) throw new ValidationError('People of other companies can read this channel. Choose one of your own', 'shared_channel')
    if (!channel.member) throw new ValidationError(`Invite the app to ${channel.name} first: /invite @${agent.name}`, 'not_in_channel')
    values.notify = { channel: channel.id, channelName: channel.name, on: input.on ?? app.notify?.on ?? ['approvals'] }
  }
  const on = (values.notify === undefined ? app.notify : values.notify)?.on ?? []
  if (on.includes('approvals') && (values.approvers ?? app.approvers ?? []).length === 0) {
    throw new ValidationError('Name at least one approver, or nobody could press the buttons', 'approver_needed')
  }
  const updated = await change(db, app, values)
  await audit(db, organizationId, {
    actor, action: 'slack.updated', agentId: agent.id, target: updated.notify?.channelName, detail: { on, approvers: updated.approvers?.map(({ id }) => id) },
  })
  return presentApp(updated)
}

/** The app was removed on Slack's side, or its token no longer works. */
export async function markDisconnected(db: DB, app: SlackApp, error: string): Promise<void> {
  const updated = await db
    .update(slackApps)
    .set({ status: 'disconnected', botToken: null, error })
    .where(inOrganization(slackApps, app.organizationId, eq(slackApps.id, app.id), eq(slackApps.status, 'connected')))
    .returning({ id: slackApps.id })
  if (updated.length === 0) return
  slackChanges.emit('change')
  await audit(db, app.organizationId, { actor: 'system', action: 'slack.disconnected', agentId: app.agentId, target: app.teamName, detail: { error } })
  await fireWebhooks(db, app.organizationId, 'slack.disconnected', { agent_id: app.agentId, app_id: app.appId, error })
}

/** Runs a call to Slack and notices when the app is gone. */
export async function withApp<T>(db: DB, app: SlackApp, call: (client: ReturnType<typeof slackClient>) => Promise<T>): Promise<T> {
  try {
    return await call(slackClient(open(app, 'botToken')))
  } catch (err) {
    const error = slackError(err)
    if (isGone(error)) await markDisconnected(db, app, error!)
    throw err
  }
}

/** Removes the app from the workspace and forgets its credentials. The app itself stays in the customer's Slack settings. */
export async function disconnectSlack(db: DB, organizationId: string, agentId: string, actor: string): Promise<{ appId: string | null; uninstalled: boolean } | null> {
  const app = await findApp(db, organizationId, agentId)
  if (!app) return null
  let uninstalled = false
  if (app.botToken) {
    // Slack reports the removal at once. By then it is no news, or it would look as if someone else had done it
    await change(db, app, { status: 'disconnected' })
    try {
      const client = slackClient(open(app, 'botToken'))
      if (app.clientId && app.clientSecret) await client.apps.uninstall({ client_id: app.clientId, client_secret: open(app, 'clientSecret') })
      else await client.auth.revoke()
      uninstalled = true
    } catch {
      // The credentials are deleted either way, and the answer says that the app is still installed
    }
  }
  await db.delete(slackApps).where(inOrganization(slackApps, organizationId, eq(slackApps.id, app.id)))
  slackChanges.emit('change')
  await audit(db, organizationId, { actor, action: 'slack.disconnected', agentId, target: app.teamName, detail: { uninstalled } })
  return { appId: app.appId, uninstalled }
}

/** Finds an app by the id in its event address. */
export async function appForEvents(db: DB, id: string): Promise<SlackApp | undefined> {
  // cross-organization: Slack calls without an API key, and the signature is checked with this app's secret
  const [app] = await db.select().from(slackApps).where(eq(slackApps.id, id)).limit(1)
  return app
}

/** Every app that Pigeons keeps a connection open for. */
export async function socketApps(db: DB): Promise<SlackApp[]> {
  const rows = await db
    .select({ app: slackApps })
    .from(slackApps)
    // cross-organization: one server connects the apps of all its active organizations
    .innerJoin(organizations, eq(organizations.id, slackApps.organizationId))
    .where(and(eq(slackApps.mode, 'socket'), eq(slackApps.status, 'connected'), ne(organizations.status, 'suspended')))
  return rows.map(({ app }) => app)
}

export async function noteError(db: DB, app: SlackApp, error: string | null): Promise<void> {
  if (app.error === error) return
  await db.update(slackApps).set({ error }).where(inOrganization(slackApps, app.organizationId, eq(slackApps.id, app.id)))
}
