import { createHmac } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'

type Params = Record<string, any>
export interface SlackCall {
  method: string
  token: string | undefined
  params: Params
}

export const HOME = 'T0HOME00'
export const PEOPLE: Record<string, any> = {
  U0SAM000: { id: 'U0SAM000', team_id: HOME, name: 'sam', profile: { display_name: 'sam' } },
  // Never set a display name, as many people have not. Slack shows the full name then
  U0KIM000: { id: 'U0KIM000', team_id: HOME, name: 'kim.w', real_name: 'Kim Woo', profile: { display_name: '', real_name: 'Kim Woo' } },
  U0ANN000: { id: 'U0ANN000', team_id: HOME, name: 'ann', profile: { display_name: 'Ann' } },
  U0GUEST0: { id: 'U0GUEST0', team_id: HOME, name: 'guest', is_ultra_restricted: true, profile: { display_name: 'Guest' } },
  U0OTHER0: { id: 'U0OTHER0', team_id: 'T0ELSE00', name: 'other', profile: { display_name: 'Other' } },
  U0BOT000: { id: 'U0BOT000', team_id: HOME, name: 'robot', is_bot: true, profile: { display_name: 'Robot' } },
  U0TWIN01: { id: 'U0TWIN01', team_id: HOME, name: 'twin1', profile: { display_name: 'twin' } },
  U0TWIN02: { id: 'U0TWIN02', team_id: HOME, name: 'twin2', profile: { display_name: 'twin' } },
}
export const CHANNELS: Record<string, any> = {
  C0TEAM00: { id: 'C0TEAM00', name: 'team', is_member: true },
  C0SHARED: { id: 'C0SHARED', name: 'shared', is_member: true, is_ext_shared: true },
  C0AWAY00: { id: 'C0AWAY00', name: 'away', is_member: false },
}

/** A stand-in for Slack: its web API, and the connections of Socket Mode. */
export async function startSlack() {
  const calls: SlackCall[] = []
  const sockets = new Set<WebSocket>()
  /** Answers instead of the usual one: a reply, a function that gives one, or `hang up` to close the connection without an answer */
  const answers: Record<string, Params | 'hang up' | ((params: Params) => Params | Promise<Params>) | undefined> = {}
  const acks: string[] = []
  let count = 0
  let clock = 1_700_000_000
  let onCreate: ((manifest: Params) => Promise<void>) | undefined

  const usual: Record<string, (params: Params) => Params | Promise<Params>> = {
    'apps.manifest.create': async ({ manifest, generate_app_token }) => {
      await onCreate?.(typeof manifest === 'string' ? JSON.parse(manifest) : manifest)
      const n = ++count
      return {
        app_id: `A${n}`,
        credentials: { client_id: `client-${n}`, client_secret: `client-secret-${n}`, signing_secret: `signing-secret-${n}`, verification_token: 'v' },
        ...(String(generate_app_token) === 'true' ? { app_token: `xapp-${n}` } : {}),
      }
    },
    'auth.test': () => ({ team_id: HOME, team: 'Home', user_id: 'U0SELF00', bot_id: 'B1' }),
    'bots.info': () => ({ bot: { id: 'B1', app_id: `A${count}` } }),
    'oauth.v2.access': () => ({ app_id: `A${count}`, access_token: 'xoxb-installed', team: { id: HOME, name: 'Home' } }),
    'users.info': ({ user }) => (PEOPLE[user] ? { user: PEOPLE[user] } : { ok: false, error: 'user_not_found' }),
    'users.list': () => ({ members: Object.values(PEOPLE) }),
    'conversations.info': ({ channel }) =>
      channel.startsWith('D') ? { channel: { id: channel, is_im: true, user: channel.replace(/^D/, 'U') } }
        : CHANNELS[channel] ? { channel: CHANNELS[channel] } : { ok: false, error: 'channel_not_found' },
    'conversations.list': () => ({ channels: Object.values(CHANNELS) }),
    'conversations.open': ({ users }) => ({ channel: { id: users.replace(/^U/, 'D') } }),
    'chat.postMessage': ({ channel }) => ({ channel, ts: `${++clock}.000100` }),
    'apps.connections.open': () => ({ url: `ws://127.0.0.1:${(http.address() as AddressInfo).port}/link` }),
  }

  const http: Server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk)).on('end', async () => {
      const method = req.url!.replace(/^\/api\//, '')
      const params: Params = req.headers['content-type']?.includes('json') ? JSON.parse(raw || '{}') : Object.fromEntries(new URLSearchParams(raw))
      if (typeof params.blocks === 'string') params.blocks = JSON.parse(params.blocks)
      const token = params.token ?? req.headers.authorization?.replace('Bearer ', '')
      calls.push({ method, token, params })
      const answer = answers[method]
      if (answer === 'hang up') return req.socket.destroy()
      const body = (typeof answer === 'function' ? await answer(params) : answer) ?? (await usual[method]?.(params)) ?? {}
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, ...body }))
    })
  })
  const ws = new WebSocketServer({ server: http })
  ws.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('message', (data) => acks.push(JSON.parse(String(data)).envelope_id))
    socket.send(JSON.stringify({ type: 'hello', num_connections: 1, connection_info: { app_id: 'A' } }))
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))

  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/`,
    calls, answers, acks, sockets,
    of: (method: string) => calls.filter((call) => call.method === method),
    whenCreating: (check: typeof onCreate) => (onCreate = check),
    push: (type: string, payload: unknown, id = `env-${++count}`) => {
      for (const socket of sockets) socket.send(JSON.stringify({ type, envelope_id: id, payload, accepts_response_payload: false }))
      return id
    },
    close: () => {
      for (const socket of sockets) socket.terminate()
      ws.close()
      http.close()
    },
  }
}

/** Headers of a request that Slack signed. */
export function slackHeaders(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)) {
  return {
    'x-slack-request-timestamp': String(timestamp),
    'x-slack-signature': `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex')}`,
  }
}
