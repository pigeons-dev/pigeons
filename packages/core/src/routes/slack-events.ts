import { createHmac } from 'node:crypto'
import express, { Router } from 'express'
import { appForEvents, finishInstall, open } from '../services/slack/apps.js'
import { slackError } from '../services/slack/client.js'
import { receiveEvent } from '../services/slack/messages.js'
import { handleInteraction } from '../services/slack/notices.js'
import { sameSecret } from '../utils/crypto.js'
import { logError } from '../utils/log.js'
import { AppError } from '../utils/errors.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

const MAX_AGE_SECONDS = 5 * 60

function signed(secret: string, timestamp: string | undefined, body: Buffer, signature: string | undefined): boolean {
  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return false
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) return false
  const expected = `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:`).update(body).digest('hex')}`
  return sameSecret(signature, expected)
}

const page = (title: string, text: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 -apple-system,"Segoe UI",Roboto,sans-serif;max-width:32rem;margin:20vh auto;padding:0 16px}</style></head>
<body><h1>${title}</h1><p>${text}</p></body></html>`

/** What Slack calls: events and buttons of one app, and the end of an installation. No API key; Slack signs its requests. */
export function createSlackEventRoutes(db: DB, config: Config): Router {
  const router = Router()

  // The signature covers the exact bytes, so the body is read as it is
  router.post('/events/:id', express.raw({ type: () => true, limit: '1mb' }), async (req, res, next) => {
    try {
      const app = await appForEvents(db, req.params.id)
      if (!app || app.mode !== 'http') {
        res.status(404).end()
        return
      }
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
      let body: any
      try {
        const text = raw.toString('utf8')
        body = req.is('application/x-www-form-urlencoded') ? JSON.parse(new URLSearchParams(text).get('payload') ?? '') : JSON.parse(text)
      } catch {
        res.status(400).end()
        return
      }

      // Slack tries the address while it creates the app, before Pigeons can know the secret. The answer says nothing
      if (app.status === 'creating' && !app.signingSecret && body?.type === 'url_verification') {
        res.type('text/plain').send(String(body.challenge ?? ''))
        return
      }
      if (!app.signingSecret || !signed(open(app, 'signingSecret'), req.get('x-slack-request-timestamp'), raw, req.get('x-slack-signature'))) {
        res.status(401).end()
        return
      }
      if (body.type === 'url_verification') {
        res.type('text/plain').send(String(body.challenge ?? ''))
        return
      }
      if (body.type === 'event_callback') {
        await receiveEvent(db, app, body.event ?? {})
        res.status(200).end()
        return
      }
      res.status(200).end()
      await handleInteraction(db, config, app, body).catch((err) => logError('A Slack button could not be handled', err))
    } catch (err) {
      next(err)
    }
  })

  router.get('/oauth', async (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cache-Control', 'no-store')
    const { state, code } = req.query
    try {
      const done = typeof state === 'string' && typeof code === 'string' ? await finishInstall(db, config, state, code) : null
      if (done) res.type('html').send(page('Connected to Slack', 'The agent can now be used in Slack. You can close this page.'))
      else res.status(400).type('html').send(page('This link cannot be used', 'It was used already, it is too old, or the installation was canceled. See whether the agent is connected with <code>pigeons slack status</code>, and get a new link with <code>pigeons slack install</code>, followed by the name of the agent.'))
    } catch (err) {
      if (!(err instanceof AppError) && !slackError(err)) logError('A Slack installation failed', err)
      res.status(502).type('html').send(page('Not connected', 'Slack did not confirm the installation. Get a new link with <code>pigeons slack install</code>, followed by the name of the agent.'))
    }
  })

  return router
}
