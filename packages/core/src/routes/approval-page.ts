import express, { Router } from 'express'
import { approve, openLink, reject, type PresentedApproval, type Scope } from '../services/approvals.js'
import { isPublicMailDomain } from '../services/contact-rules.js'
import { dropMessage, releaseMessage } from '../services/screening.js'
import { downloadHeaders, readStoredAttachment } from '../services/attachments.js'
import { inWords } from '../services/slack/notices.js'
import { domainOf } from '../services/domain-policy.js'
import { logError } from '../utils/log.js'
import { AppError } from '../utils/errors.js'
import type { DB } from '../db/index.js'
import type { Config } from '../config.js'

type Shown = PresentedApproval & { agent: string }

const escape = (value: unknown) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

const STYLE = `
:root { color-scheme: light dark; --bg: #f6f9fc; --card: #fff; --text: #1f2937; --soft: #6b7280; --line: #e5e7eb; --main: #656ee8; --no: #b42318; }
@media (prefers-color-scheme: dark) { :root { --bg: #0f1115; --card: #191c22; --text: #e5e7eb; --soft: #9ca3af; --line: #2d323b; --main: #7c84f0; --no: #f97066; } }
* { box-sizing: border-box; }
body { font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: var(--text); background: var(--bg); margin: 0; padding: 24px 16px 64px; }
main { max-width: 640px; margin: 0 auto; }
h1 { font-size: 22px; margin: 0 0 16px; }
article { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 20px; margin: 0 0 20px; }
dl { display: grid; grid-template-columns: auto 1fr; gap: 4px 16px; margin: 0 0 16px; }
dt { color: var(--soft); } dd { margin: 0; overflow-wrap: anywhere; }
.why { background: var(--bg); border-radius: 8px; padding: 10px 12px; margin: 0 0 16px; }
pre, iframe, textarea, input[type=text] { width: 100%; border: 1px solid var(--line); border-radius: 8px; background: var(--card); color: inherit; font: inherit; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; padding: 12px; margin: 0 0 12px; max-height: 420px; overflow: auto; }
iframe { height: 360px; background: #fff; margin: 0 0 12px; }
textarea { min-height: 180px; padding: 10px; } input[type=text] { padding: 9px 10px; margin: 0 0 10px; }
button { font: inherit; border-radius: 8px; border: 1px solid var(--line); background: var(--card); color: inherit; padding: 11px 16px; cursor: pointer; width: 100%; margin: 0 0 8px; }
button.main { background: var(--main); border-color: var(--main); color: #fff; font-weight: 600; } button.no { color: var(--no); }
button:focus-visible, summary:focus-visible { outline: 3px solid var(--main); outline-offset: 2px; }
summary { cursor: pointer; color: var(--soft); padding: 8px 0; } .soft { color: var(--soft); font-size: 14px; }
`

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${escape(title)}</title><style>${STYLE}</style></head>
<body><main><h1>${escape(title)}</h1>${body}</main></body></html>`
}

const OUTCOME: Record<string, string> = {
  approved: 'Approved and sent.',
  rejected: 'Rejected. It was not sent.',
  expired: 'The time ran out. It was not sent.',
  canceled: 'Withdrawn. It was not sent.',
}

const deadline = (time: string) =>
  `${new Date(time).toLocaleString('en-GB', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })} UTC`

const sizeOf = (bytes: number) => (bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`)

function card(approval: Shown, token: string, note?: string): string {
  const { message } = approval
  // Whoever decides can look at what would be sent along. The names are the agent's text
  const files = (message.attachments ?? [])
    .map((file) => `<a href="/v1/a/${encodeURIComponent(token)}/files/${encodeURIComponent(approval.id)}/${encodeURIComponent(file.id)}">${escape(file.filename)}</a> (${sizeOf(file.size)})`)
    .join(', ')
  const slack = approval.channel === 'slack'
  const details = `<dl><dt>Agent</dt><dd>${escape(approval.agent)}</dd><dt>To</dt><dd>${escape(message.toName ?? message.to.join(', '))}</dd>${
    message.cc?.length ? `<dt>Cc</dt><dd>${escape(message.cc.join(', '))}</dd>` : ''
  }${slack ? '' : `<dt>Subject</dt><dd>${escape(message.subject)}</dd>`}${files ? `<dt>Files</dt><dd>${files}</dd>` : ''}</dl>`
  if (approval.status !== 'pending') return `<article>${details}<p>${OUTCOME[approval.status]}</p></article>`

  const button = (label: string, decision: string, kind = '') =>
    `<button class="${kind}" name="decision" value="${decision}">${label}</button>`
  const people = slack ? [message.toName ?? approval.recipients[0]] : approval.recipients
  const domains = [...new Set(people.map(domainOf))]
  const who = people.length === 1 ? escape(people[0]) : 'these people'
  const why =
    slack
      ? `People outside your workspace can read ${escape(people.join(', '))}.`
      : approval.why === 'sender_check_failed'
      ? `Mail from ${escape(people.join(', '))} failed its sender check, so the address may be forged and this reply may reach someone who never wrote.`
      : approval.why === 'secret_found'
      ? 'This message seems to hold a password or a key. Check that it is meant to be sent.'
      : approval.why === 'data_in_link'
      ? 'A link or a picture in this message carries a long piece of data in its address. Opening the mail would send that data to the server behind the address.'
      : approval.why === 'sender_not_confirmed'
      ? `Nobody could confirm that the mail from ${escape(people.join(', '))} really came from there. If the address was forged, this reply reaches someone who never wrote.`
      : `This agent has not talked to ${escape(people.join(', '))} before.`
  // What the recipient will see: the HTML version when there is one, in a frame that can run and load nothing
  const content = message.html
    ? `<iframe sandbox title="The message" srcdoc="${escape(message.html)}"></iframe>${
        message.text ? `<details><summary>Plain text version</summary><pre>${escape(message.text)}</pre></details>` : ''
      }`
    : `<pre>${escape(message.text)}</pre>`

  return `<article>${note ? `<p class="why">${escape(note)}</p>` : ''}${details}
<p class="why">${why}${approval.reason ? `<br><b>The agent says:</b> ${escape(approval.reason)}` : ''}</p>${content}
<form method="post"><input type="hidden" name="id" value="${escape(approval.id)}">
${button('Approve and send', 'approve', 'main')}
${button(`Approve, and always allow ${who}`, 'allow_address')}
${slack || domains.some(isPublicMailDomain) ? '' : button(`Approve, and always allow everyone at ${escape(domains.join(', '))}`, 'allow_domain')}
${button('Reject', 'reject', 'no')}
</form>
${
  message.html
    ? ''
    : `<details><summary>Edit before sending</summary><form method="post"><input type="hidden" name="id" value="${escape(approval.id)}">
${slack ? '' : `<label>Subject<input type="text" name="subject" value="${escape(message.subject)}"></label>`}
<label>Message<textarea name="text">${escape(message.text)}</textarea></label>
${button('Send the edited message', 'approve', 'main')}</form></details>`
}
<details><summary>Reject with a reason, or for good</summary><form method="post"><input type="hidden" name="id" value="${escape(approval.id)}">
<label>Reason, which the agent can read (optional)<input type="text" name="reason" maxlength="1000"></label>
${button('Reject with this reason', 'reject', 'no')}${button(`Reject, and never allow ${who}`, 'block_address', 'no')}</form></details>
<p class="soft">Without an answer by ${escape(deadline(approval.expiresAt))} it is not sent.</p></article>`
}

type HeldMail = NonNullable<Awaited<ReturnType<typeof openLink>>>['messages'][number]

const REVIEWED: Record<string, string> = { released: 'Released to the agent.', dropped: 'Dropped. The agent never sees it.' }

/** Mail that was kept from an agent. Only its text is shown, and as text: this page is for a person who decides. */
function heldCard(message: HeldMail, note?: string): string {
  const details = `<dl><dt>For</dt><dd>${escape(message.agent)}</dd><dt>From</dt><dd>${escape(message.from)}${
    message.trust === 'unverified' ? ' <span class="soft">(sender not confirmed)</span>' : ''
  }</dd><dt>Subject</dt><dd>${escape(message.subject ?? '(no subject)')}</dd></dl>`
  if (message.review !== 'pending') return `<article>${note ? `<p class="why">${escape(note)}</p>` : ''}${details}<p>${REVIEWED[message.review]}</p></article>`
  const text = message.text ?? ''
  return `<article>${note ? `<p class="why">${escape(note)}</p>` : ''}${details}
<p class="why">This mail was kept from the agent, because ${escape(inWords(message.warnings) || 'it looks like an attempt to steer it')}. Do nothing it asks for.</p>
<pre>${escape(text.slice(0, 20_000))}${text.length > 20_000 ? '\n...' : ''}</pre>
${message.hasHtml ? '<p class="soft">It also has an HTML version, which is not shown here.</p>' : ''}
<form method="post"><input type="hidden" name="id" value="${escape(message.id)}"><input type="hidden" name="kind" value="message">
<button class="main" name="decision" value="release">Release to the agent</button>
<button class="no" name="decision" value="drop">Drop</button>
</form></article>`
}

/**
 * The page behind the link in an approval email. The random token in the address is the proof, so there is no API
 * key. Opening the page changes nothing and it runs no script: mail scanners open links, and only a pressed
 * button decides.
 */
export function createApprovalPageRoutes(db: DB, config: Config): Router {
  const router = Router()

  router.use((_req, res, next) => {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    )
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cache-Control', 'no-store')
    next()
  })

  const missing = () => page('Link not found', '<p>This approval link is not valid any more. Nothing was sent.</p>')

  const show = (token: string, approvals: Shown[], notes: Record<string, string> = {}, held: HeldMail[] = []) => {
    const toSend = approvals.filter((approval) => approval.status === 'pending')
    const toReview = held.filter((message) => message.review === 'pending')
    const waiting = toSend.length + toReview.length
    const title =
      waiting === 0 ? 'Nothing left to decide'
      : waiting > 1 ? `${waiting} messages to decide`
      : toReview.length === 1 ? 'Give this email to the agent?'
      : toSend[0].channel === 'slack' ? 'Send this Slack message?' : 'Send this email?'
    return page(title, approvals.map((approval) => card(approval, token, notes[approval.id])).join('') + held.map((message) => heldCard(message, notes[message.id])).join(''))
  }

  router.get('/:token', async (req, res, next) => {
    try {
      const link = await openLink(db, req.params.token)
      res.status(link ? 200 : 404).type('html').send(link ? show(req.params.token, link.approvals, {}, link.messages) : missing())
    } catch (err) {
      next(err)
    }
  })

  // A file of a message that waits, for the person who decides. The link is what lets them see it, as it lets them decide
  router.get('/:token/files/:approvalId/:attachmentId', async (req, res, next) => {
    try {
      const link = await openLink(db, req.params.token)
      const approval = link?.approvals.find((listed) => listed.id === req.params.approvalId)
      if (!link || !approval?.message.attachments?.some((file) => file.id === req.params.attachmentId)) {
        res.status(404).type('html').send(missing())
        return
      }
      const owner = approval.messageId ? { type: 'message' as const, id: approval.messageId } : { type: 'approval' as const, id: approval.id }
      const file = await readStoredAttachment(db, link.organizationId, owner, req.params.attachmentId)
      res.set(downloadHeaders(file)).end(file.content)
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 404) res.status(404).type('html').send(missing())
      else next(err)
    }
  })

  router.post('/:token', express.urlencoded({ extended: false, limit: '1mb' }), async (req, res, next) => {
    try {
      const link = await openLink(db, req.params.token)
      const { id, decision, subject, text, reason, kind } = (req.body ?? {}) as Record<string, string | undefined>
      const known = kind === 'message' ? link?.messages.some((message) => message.id === id) : link?.approvals.some((approval) => approval.id === id)
      if (!link || !known) {
        res.status(404).type('html').send(missing())
        return
      }

      const by = `person:${link.sentTo}`
      const notes: Record<string, string> = {}
      if (kind === 'message') {
        try {
          if (decision === 'release') await releaseMessage(db, link.organizationId, id!, by)
          else if (decision === 'drop') await dropMessage(db, link.organizationId, id!, by)
          else notes[id!] = 'Choose one of the buttons.'
        } catch (err) {
          if (!(err instanceof AppError)) logError('A review failed', err)
          notes[id!] = err instanceof AppError ? err.message : 'That did not work. Nothing was changed, so you can try again.'
        }
        const now = await openLink(db, req.params.token)
        res.type('html').send(now ? show(req.params.token, now.approvals, notes, now.messages) : missing())
        return
      }
      const allow: Record<string, Scope | undefined> = { approve: undefined, allow_address: 'address', allow_domain: 'domain' }
      try {
        if (decision && Object.hasOwn(allow, decision)) {
          await approve(db, config, link.organizationId, id!, { by, allow: allow[decision], ...(subject ? { subject: subject.replace(/[\r\n\u2028\u2029]+/g, ' ').slice(0, 998) } : {}), ...(text ? { text } : {}) })
        } else if (decision === 'reject' || decision === 'block_address') {
          await reject(db, link.organizationId, id!, { by, reason: reason || undefined, block: decision === 'block_address' ? 'address' : undefined })
        } else {
          notes[id!] = 'Choose one of the buttons.'
        }
      } catch (err) {
        if (!(err instanceof AppError)) logError('Approval failed', err)
        notes[id!] = err instanceof AppError ? err.message : 'It could not be sent. Nothing went out, so you can try again.'
      }
      const updated = await openLink(db, req.params.token)
      res.type('html').send(updated ? show(req.params.token, updated.approvals, notes, updated.messages) : missing())
    } catch (err) {
      next(err)
    }
  })

  return router
}
