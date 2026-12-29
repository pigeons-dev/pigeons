import type { Response } from 'undici'
import { UnprocessableError } from '../../utils/errors.js'
import { fetchWebhook } from '../../utils/url-validation.js'
import { A2A_VERSION, type A2aMessage, type A2aTask } from './protocol.js'

export interface Endpoint {
  url: string
  binding: 'JSONRPC' | 'HTTP+JSON'
  tenant?: string
  /** The header its key goes in, when it is not a bearer token */
  keyHeader?: string
}

const TIMEOUT_MS = 10_000
/** An agent that answers a message at once, instead of making a task of it, does its work during the call */
const ANSWER_MS = 60_000
const MAX_BYTES = 2 * 1024 * 1024

/** What went wrong with a call, and whether the other side can have received it. */
export class CallError extends Error {
  constructor(
    message: string,
    /** `denied`: the key is no longer accepted */
    public readonly kind: 'not_sent' | 'refused' | 'unknown' | 'not_found' | 'denied',
  ) {
    super(message)
  }
}

/** Error codes of connections that were never made, so nothing was received. */
const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED'])

async function readJson(response: Response): Promise<any> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += (chunk as Uint8Array).length
    if (size > MAX_BYTES) throw new Error('The answer is too large')
    chunks.push(chunk as Uint8Array)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

const pick = (value: unknown, length: number) => (typeof value === 'string' ? value.slice(0, length) : null)

/**
 * Reads the card of an agent on another server, and chooses how to call it. The address to call has to be on the
 * host of the card: the operator chose that host, and the key must not go anywhere else.
 */
export async function readCard(cardUrl: string): Promise<{ endpoint: Endpoint; name: string | null; description: string | null }> {
  const url = secureUrl(cardUrl, 'The card')
  let card: any
  try {
    const response = await fetchWebhook(url.href, { headers: { accept: 'application/json', 'A2A-Version': A2A_VERSION }, signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (response.status !== 200) throw new Error(`it answered ${response.status}`)
    card = await readJson(response)
  } catch (err) {
    const why = err instanceof Error ? err.message.replace(/^Webhook URL/, 'the address') : 'no answer'
    throw new UnprocessableError(`The card could not be read: ${why}`, 'card_unreadable')
  }
  const offered = Array.isArray(card?.supportedInterfaces) ? card.supportedInterfaces : []
  const chosen = offered.find(
    (entry: any) => String(entry?.protocolVersion) === A2A_VERSION && (entry.protocolBinding === 'JSONRPC' || entry.protocolBinding === 'HTTP+JSON'),
  )
  if (!chosen) throw new UnprocessableError(`This agent does not offer A2A ${A2A_VERSION} over JSON-RPC or HTTP`, 'a2a_not_supported')
  const target = secureUrl(chosen.url, 'The address in the card')
  if (target.host !== url.host) {
    throw new UnprocessableError(`The card sends calls to another host, ${target.host}. Ask for a card on that host`, 'card_other_host')
  }
  const schemes = Object.values((card.securitySchemes ?? {}) as Record<string, any>)
  const bearer = schemes.some((scheme) => scheme?.httpAuthSecurityScheme?.scheme?.toLowerCase() === 'bearer')
  const header = schemes.find((scheme) => scheme?.apiKeySecurityScheme?.location === 'header')?.apiKeySecurityScheme?.name
  return {
    endpoint: {
      url: target.href.replace(/\/+$/, ''),
      binding: chosen.protocolBinding,
      ...(chosen.tenant ? { tenant: String(chosen.tenant).slice(0, 200) } : {}),
      ...(!bearer && typeof header === 'string' && /^[A-Za-z0-9-]{1,100}$/.test(header) ? { keyHeader: header } : {}),
    },
    name: pick(card.name, 255),
    description: pick(card.description, 1000),
  }
}

function secureUrl(value: unknown, what: string): URL {
  let url: URL
  try {
    url = new URL(String(value))
  } catch {
    throw new UnprocessableError(`${what} is not a valid address`, 'invalid_address')
  }
  if (url.protocol !== 'https:') throw new UnprocessableError(`${what} must use https`, 'invalid_address')
  if (url.username || url.password) throw new UnprocessableError(`${what} must not hold a password`, 'invalid_address')
  return url
}

async function call(endpoint: Endpoint, key: string | null, rpc: string, http: { method: string; path: string }, params: Record<string, unknown>, timeoutMs = TIMEOUT_MS): Promise<any> {
  const body = { ...params, ...(endpoint.tenant ? { tenant: endpoint.tenant } : {}) }
  const jsonRpc = endpoint.binding === 'JSONRPC'
  const get = !jsonRpc && http.method === 'GET'
  const query = get && Object.keys(body).length ? `?${new URLSearchParams(Object.entries(body).map(([name, value]): [string, string] => [name, String(value)]))}` : ''
  const tenant = !jsonRpc && endpoint.tenant ? `/${encodeURIComponent(endpoint.tenant)}` : ''
  let response: Response
  let answer: any
  try {
    response = await fetchWebhook(jsonRpc ? endpoint.url : `${endpoint.url}${tenant}${http.path}${query}`, {
      method: jsonRpc ? 'POST' : http.method,
      headers: {
        accept: 'application/json, application/a2a+json',
        'A2A-Version': A2A_VERSION,
        ...(get ? {} : { 'content-type': jsonRpc ? 'application/json' : 'application/a2a+json' }),
        ...(key ? (endpoint.keyHeader ? { [endpoint.keyHeader]: key } : { authorization: `Bearer ${key}` }) : {}),
      },
      ...(get ? {} : { body: JSON.stringify(jsonRpc ? { jsonrpc: '2.0', id: 1, method: rpc, params: body } : body) }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    const code = String((err as any)?.cause?.code ?? (err as any)?.code ?? '')
    const blocked = /private or reserved|Cannot resolve/.test(String((err as Error)?.message) + String((err as any)?.cause?.message))
    throw new CallError(code || 'no answer', NEVER_SENT.has(code) || blocked ? 'not_sent' : 'unknown')
  }
  if (response.status === 429 || response.status === 503) {
    await response.body?.cancel().catch(() => {})
    throw new CallError(`it answered ${response.status}`, 'not_sent')
  }
  if (response.status === 401) {
    await response.body?.cancel().catch(() => {})
    throw new CallError('it does not accept our key', 'denied')
  }
  try {
    answer = await readJson(response)
  } catch {
    // An error page of a proxy does not say whether the server behind it got the call
    throw new CallError(`it answered ${response.status} without a readable result`, response.ok || response.status >= 500 ? 'unknown' : 'refused')
  }
  const error = answer?.error
  if (error || !response.ok) {
    const missing = error?.code === -32001 || response.status === 404
    throw new CallError(pick(error?.message, 300) ?? `it answered ${response.status}`, missing ? 'not_found' : response.status === 403 ? 'denied' : 'refused')
  }
  return jsonRpc ? answer.result : answer
}

/**
 * Makes sure that the other server is there, right before a message goes to it. A proxy in front of a server that is
 * being restarted answers the message itself, and the answer does not say whether the message got through. Reading the
 * card changes nothing over there, so when that fails, the message can wait and be sent later.
 */
export async function requireReachable(cardUrl: string): Promise<void> {
  let status: number
  try {
    const response = await fetchWebhook(cardUrl, {
      headers: { accept: 'application/json', 'cache-control': 'no-cache', 'A2A-Version': A2A_VERSION }, signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    status = response.status
    await response.body?.cancel().catch(() => {})
  } catch (err) {
    throw new CallError(String((err as any)?.cause?.code ?? (err as any)?.code ?? '') || 'no answer', 'not_sent')
  }
  if (status >= 500 || status === 429) throw new CallError(`it answered ${status}`, 'not_sent')
}

/** Gives the other agent a message, and does not wait for its work. */
export async function sendMessage(endpoint: Endpoint, key: string | null, message: A2aMessage): Promise<{ task?: A2aTask; message?: A2aMessage }> {
  const result = await call(endpoint, key, 'SendMessage', { method: 'POST', path: '/message:send' }, {
    message, configuration: { acceptedOutputModes: ['text/plain', 'application/json'], returnImmediately: true },
  }, ANSWER_MS)
  if (!result?.task?.id && !result?.message) throw new CallError('it answered with neither a task nor a message', 'unknown')
  return result
}

export async function fetchTask(endpoint: Endpoint, key: string | null, id: string): Promise<A2aTask> {
  const http = { method: 'GET', path: `/tasks/${encodeURIComponent(id)}` }
  // Over HTTP the id is in the path
  const task = await call(endpoint, key, 'GetTask', http, endpoint.binding === 'JSONRPC' ? { id, historyLength: 5 } : { historyLength: 5 })
  if (!task?.status?.state) throw new CallError('it answered without a task', 'unknown')
  return task
}

export async function cancelRemoteTask(endpoint: Endpoint, key: string | null, id: string): Promise<void> {
  const http = { method: 'POST', path: `/tasks/${encodeURIComponent(id)}:cancel` }
  await call(endpoint, key, 'CancelTask', http, endpoint.binding === 'JSONRPC' ? { id } : {})
}
