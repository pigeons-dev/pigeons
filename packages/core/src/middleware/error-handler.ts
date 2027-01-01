import type { Request, Response, NextFunction } from 'express'
import { logError } from '../utils/log.js'
import { AppError } from '../utils/errors.js'
import { ZodError } from 'zod'

const SES_REFUSALS = new Set(['MessageRejected', 'MailFromDomainNotVerifiedException', 'AccountSuspendedException', 'SendingPausedException'])

/** Without the names AWS has for things, which hold the number of the account. */
const withoutAccount = (message: string) => message.replace(/arn:[^\s"'<>)]+/g, '[resource]').slice(0, 500)

export function errorHandler(err: Error, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        type: err.type,
        message: err.message,
        code: err.code,
      },
    })
    return
  }

  if (err instanceof ZodError) {
    const message = err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', ')
    res.status(400).json({
      error: {
        type: 'validation_error',
        message,
        code: 'invalid_request',
      },
    })
    return
  }

  // SES looked at the message and will not take it. Trying again changes nothing, and whoever sent it has to know why
  if (SES_REFUSALS.has(err.name)) {
    res.status(422).json({
      error: { type: 'validation_error', message: `Amazon SES refused this: ${withoutAccount(err.message)}`, code: 'ses_refused' },
    })
    return
  }
  if (err.name === 'TooManyRequestsException' || err.name === 'ThrottlingException') {
    res.status(429).json({
      error: { type: 'rate_limit_error', message: 'Amazon SES takes no more mail at the moment. Try again shortly', code: 'ses_busy' },
    })
    return
  }

  // Errors from the JSON body parser: the request was wrong, not the server
  const parserError = err as { type?: string }
  if (parserError.type === 'entity.parse.failed') {
    res.status(400).json({
      error: { type: 'validation_error', message: 'The request body is not valid JSON', code: 'invalid_json' },
    })
    return
  }
  // The caller hung up while it was still sending. Nobody reads the answer, and nothing went wrong here
  if (parserError.type === 'request.aborted') {
    res.status(400).json({ error: { type: 'validation_error', message: 'The request ended before its body did', code: 'request_aborted' } })
    return
  }
  if (parserError.type === 'entity.too.large') {
    res.status(413).json({
      error: { type: 'validation_error', message: 'The request body is too large', code: 'payload_too_large' },
    })
    return
  }

  logError('Unhandled error', err)
  res.status(500).json({
    error: {
      type: 'internal_error',
      message: 'An unexpected error occurred',
      code: 'internal_error',
    },
  })
}
