import { LogLevel, SocketModeClient } from '@slack/socket-mode'
import { clientOptions, slackError } from './client.js'
import { noteError, open, slackChanges, socketApps, type SlackApp } from './apps.js'
import { receiveEvent } from './messages.js'
import { handleInteraction } from './notices.js'
import type { DB } from '../../db/index.js'
import type { Config } from '../../config.js'

const CHECK_MS = 60_000

interface Envelope {
  type: string
  body: any
  ack: (response?: unknown) => Promise<void>
}

/** Keeps one connection to Slack for every app in socket mode. The apps connect out, so the server needs no address. */
export function createSlackConnections(db: DB, config: Config) {
  const open_ = new Map<string, { client: SocketModeClient; token: string }>()
  let stopped = false
  let running: Promise<void> | null = null
  let again = false

  function connect(app: SlackApp, token: string) {
    const client = new SocketModeClient({ appToken: token, logLevel: LogLevel.ERROR, clientOptions: clientOptions() })
    client.on('slack_event', async ({ type, body, ack }: Envelope) => {
      try {
        const current = (await socketApps(db)).find(({ id }) => id === app.id)
        if (!current) return
        if (type === 'events_api') {
          // Confirmed only once it is stored, so Slack sends it again if that fails
          await receiveEvent(db, current, body?.event ?? {})
          await ack()
        } else {
          await ack()
          if (type === 'interactive') await handleInteraction(db, config, current, body ?? {})
        }
      } catch (err) {
        console.error('A Slack event could not be handled:', err instanceof Error ? err.message : err)
      }
    })
    client.on('connected', () => void noteError(db, app, null).catch(() => {}))
    open_.set(app.id, { client, token })
    client.start().catch(async (err) => {
      // Tried again at the next check
      open_.delete(app.id)
      const why = slackError(err) ?? (err instanceof Error ? err.message : 'no answer')
      await noteError(db, app, `The connection to Slack failed: ${why}`).catch(() => {})
    })
  }

  async function reconcile() {
    const wanted = new Map((await socketApps(db)).map((app) => [app.id, app]))
    for (const [id, { client, token }] of open_) {
      const app = wanted.get(id)
      if (app?.appToken && open(app, 'appToken') === token) continue
      open_.delete(id)
      await client.disconnect().catch(() => {})
    }
    for (const app of wanted.values()) {
      if (stopped || open_.has(app.id)) continue
      if (app.appToken) connect(app, open(app, 'appToken'))
    }
  }

  /** One at a time. A change that arrives meanwhile leads to one more round. */
  function check() {
    if (stopped) return
    if (running) {
      again = true
      return
    }
    running = reconcile()
      .catch((err) => console.error('Slack connections could not be checked:', err instanceof Error ? err.message : err))
      .finally(() => {
        running = null
        if (again) {
          again = false
          check()
        }
      })
  }

  let timer: ReturnType<typeof setInterval> | undefined
  return {
    start() {
      slackChanges.on('change', check)
      timer = setInterval(check, CHECK_MS)
      timer.unref()
      check()
    },
    async stop() {
      stopped = true
      slackChanges.off('change', check)
      clearInterval(timer)
      await running
      await Promise.all([...open_.values()].map(({ client }) => client.disconnect().catch(() => {})))
      open_.clear()
    },
  }
}
