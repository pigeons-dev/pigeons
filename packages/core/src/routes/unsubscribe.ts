import { Router } from 'express'
import { unsubscribeByToken } from '../services/unsubscribe.js'
import type { DB } from '../db/index.js'

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<style>
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #374151; background: #f6f9fc; margin: 0; padding: 48px 16px; }
main { max-width: 420px; margin: 0 auto; background: #fff; border-radius: 8px; padding: 32px; text-align: center; }
h1 { font-size: 20px; margin: 0 0 12px; }
p { margin: 0 0 20px; line-height: 1.5; }
button { background: #656ee8; color: #fff; border: 0; border-radius: 6px; padding: 10px 20px; font-size: 15px; cursor: pointer; }
</style>
</head>
<body><main><h1>${title}</h1>${body}</main></body>
</html>`
}

/**
 * Public unsubscribe link sent in marketing email. No API key: the random token in the URL is the proof.
 *
 * POST is the one-click request mail clients send (RFC 8058). GET only shows a confirmation button, because
 * link scanners and mail previews open links and must not unsubscribe anyone.
 */
export function createUnsubscribeRoutes(db: DB): Router {
  const router = Router()

  router.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'")
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cache-Control', 'no-store')
    next()
  })

  router.get('/:token', (_req, res) => {
    res.type('html').send(
      page(
        'Unsubscribe',
        '<p>Stop receiving these emails?</p><form method="post"><button type="submit">Unsubscribe</button></form>',
      ),
    )
  })

  router.post('/:token', async (req, res, next) => {
    try {
      const topicId = typeof req.query.topic === 'string' ? req.query.topic : undefined
      const done = await unsubscribeByToken(db, req.params.token, topicId)
      if (!done) {
        res.status(404).type('html').send(page('Link not found', '<p>This unsubscribe link is not valid.</p>'))
        return
      }
      res.type('html').send(page('Unsubscribed', '<p>You will no longer receive these emails.</p>'))
    } catch (err) {
      next(err)
    }
  })

  return router
}
