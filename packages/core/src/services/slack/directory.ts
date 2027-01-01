import type { WebClient } from '@slack/web-api'
import { NotFoundError, ValidationError } from '../../utils/errors.js'

export interface Person {
  id: string
  name: string
  bot: boolean
  /** From another company, or a guest */
  outside: boolean
}

export interface Channel {
  id: string
  name: string
  type: 'direct' | 'group' | 'channel'
  /** People of other companies can read it */
  outside: boolean
  member: boolean
  /** The other person in a direct message */
  user?: string
}

type Home = { teamId: string | null; enterpriseId: string | null }

interface SlackUser {
  id?: string
  team_id?: string
  name?: string
  real_name?: string
  is_bot?: boolean
  is_restricted?: boolean
  is_ultra_restricted?: boolean
  is_stranger?: boolean
  deleted?: boolean
  enterprise_user?: { enterprise_id?: string }
  profile?: { display_name?: string; real_name?: string }
}

/** Anyone who is not clearly a full member of the workspace counts as outside, guests included. */
function personFrom(user: SlackUser, home: Home): Person {
  const sameTeam = Boolean(home.teamId) && user.team_id === home.teamId
  const sameEnterprise = Boolean(home.enterpriseId) && user.enterprise_user?.enterprise_id === home.enterpriseId
  const guest = Boolean(user.is_restricted || user.is_ultra_restricted || user.is_stranger)
  return {
    id: user.id!,
    name: user.profile?.display_name || user.profile?.real_name || user.real_name || user.name || user.id!,
    bot: Boolean(user.is_bot) || user.id === 'USLACKBOT',
    outside: guest || !(sameTeam || sameEnterprise),
  }
}

export async function person(client: WebClient, home: Home, id: string): Promise<Person> {
  const { user } = await client.users.info({ user: id })
  return personFrom(user as SlackUser, home)
}

/** Finds a person by id or by `@name`. A name that several people use is refused: names can be copied, ids cannot. */
export async function findPerson(client: WebClient, home: Home, who: string): Promise<Person> {
  if (/^[UW][A-Z0-9]{5,}$/.test(who)) return person(client, home, who)
  const name = who.replace(/^@/, '').toLowerCase()
  const found: SlackUser[] = []
  let cursor: string | undefined
  do {
    const page = await client.users.list({ limit: 200, cursor })
    found.push(
      ...((page.members ?? []) as SlackUser[]).filter(
        // The name that Slack shows counts as well. Many people have never set a display name, and it is their full name then
        (user) => !user.deleted && [user.name, personFrom(user, home).name].some((value) => value?.toLowerCase() === name),
      ),
    )
    cursor = page.response_metadata?.next_cursor || undefined
  } while (cursor)
  if (found.length === 0) throw new NotFoundError('Slack user', who)
  if (found.length > 1) throw new ValidationError(`Several people are called ${who}. Use the id: ${found.map(({ id }) => id).join(', ')}`, 'ambiguous_name')
  return personFrom(found[0], home)
}

interface SlackChannel {
  id?: string
  name?: string
  is_im?: boolean
  is_mpim?: boolean
  is_member?: boolean
  is_ext_shared?: boolean
  is_pending_ext_shared?: boolean
  user?: string
}

const channelFrom = (channel: SlackChannel): Channel => ({
  id: channel.id!,
  name: channel.is_im ? channel.id! : `#${channel.name ?? channel.id}`,
  type: channel.is_im ? 'direct' : channel.is_mpim ? 'group' : 'channel',
  outside: Boolean(channel.is_ext_shared || channel.is_pending_ext_shared),
  member: channel.is_im || channel.is_mpim ? true : Boolean(channel.is_member),
  ...(channel.user ? { user: channel.user } : {}),
})

/** Finds a channel by id or by `#name`. */
export async function findChannel(client: WebClient, which: string): Promise<Channel> {
  if (/^[CDG][A-Z0-9]{5,}$/.test(which)) return channelFrom((await client.conversations.info({ channel: which })).channel as SlackChannel)
  const name = which.replace(/^#/, '').toLowerCase()
  let cursor: string | undefined
  do {
    const page = await client.conversations.list({ limit: 200, cursor, exclude_archived: true, types: 'public_channel,private_channel' })
    const match = ((page.channels ?? []) as SlackChannel[]).find((channel) => channel.name === name)
    if (match) return channelFrom(match)
    cursor = page.response_metadata?.next_cursor || undefined
  } while (cursor)
  throw new NotFoundError('Slack channel', which)
}
