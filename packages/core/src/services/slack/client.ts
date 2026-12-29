import { ErrorCode, LogLevel, WebClient } from '@slack/web-api'
import type { Config } from '../../config.js'

let apiUrl: string | undefined

export function configureSlack(config: Pick<Config, 'slackApiUrl'>): void {
  apiUrl = config.slackApiUrl
}

/** No retries by itself: a message whose answer got lost may have been posted, and must not be posted again. */
export const clientOptions = () => ({
  ...(apiUrl ? { slackApiUrl: apiUrl } : {}),
  retryConfig: { retries: 0 },
  rejectRateLimitedCalls: true,
  allowAbsoluteUrls: false,
  timeout: 15_000,
  logLevel: LogLevel.ERROR,
})

export function slackClient(token?: string): WebClient {
  return new WebClient(token, clientOptions())
}

/** What Slack said, as its short error name, or null when it did not say anything. */
export function slackError(err: unknown): string | null {
  const { code, data } = (err ?? {}) as { code?: string; data?: { error?: string } }
  if (code === ErrorCode.PlatformError) return data?.error ?? 'unknown_error'
  if (code === ErrorCode.RateLimitedError) return 'ratelimited'
  return null
}

/** Errors that mean the app was removed or its token taken back. */
export const isGone = (error: string | null) =>
  ['account_inactive', 'app_uninstalled', 'invalid_auth', 'token_revoked', 'token_expired', 'not_authed'].includes(error ?? '')
