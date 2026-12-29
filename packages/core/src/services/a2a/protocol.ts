import type { Content, getTask } from '../tasks.js'
import type { TaskState } from '../../db/schema.js'

// The parts of A2A 1.0 that Pigeons speaks: https://a2a-protocol.org/latest/specification/
// JSON names and values follow ProtoJSON, so states are written TASK_STATE_WORKING and fields in camelCase.

export const A2A_VERSION = '1.0'
export const MAX_CHARACTERS = 256 * 1024

export interface Part {
  text?: string
  data?: unknown
  raw?: string
  url?: string
  filename?: string
  mediaType?: string
}
export interface A2aMessage {
  messageId: string
  role: 'ROLE_USER' | 'ROLE_AGENT'
  parts: Part[]
  contextId?: string
  taskId?: string
}
export interface A2aTask {
  id: string
  contextId?: string
  status: { state: string; message?: A2aMessage; timestamp?: string }
  artifacts?: Array<{ artifactId: string; name?: string; parts: Part[] }>
  history?: A2aMessage[]
}

export const toWireState = (state: TaskState) => `TASK_STATE_${state.toUpperCase()}`
export const fromWireState = (state: unknown) => String(state).replace(/^TASK_STATE_/, '').toLowerCase()

/** An error with its three spellings: the JSON-RPC code, the HTTP status, and the reason both carry. */
export class A2aError extends Error {
  constructor(
    public readonly reason: string,
    public readonly rpcCode: number,
    public readonly httpStatus: number,
    message: string,
    public readonly field?: string,
  ) {
    super(message)
  }

  /** The google.rpc status that goes with the HTTP status */
  get status(): string {
    if (this.rpcCode <= -32002 && this.rpcCode >= -32009 && this.rpcCode !== -32005 && this.rpcCode !== -32006) return 'FAILED_PRECONDITION'
    return { 400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 404: 'NOT_FOUND', 429: 'RESOURCE_EXHAUSTED', 503: 'UNAVAILABLE' }[this.httpStatus] ?? 'INTERNAL'
  }

  get details() {
    if (this.field) return [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: this.field, description: this.message }] }]
    return [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: this.reason, domain: 'a2a-protocol.org', metadata: { timestamp: new Date().toISOString() } }]
  }
}

export const errors = {
  taskNotFound: () => new A2aError('TASK_NOT_FOUND', -32001, 404, 'The task does not exist or is not accessible'),
  notCancelable: () => new A2aError('TASK_NOT_CANCELABLE', -32002, 400, 'The task is finished, so it cannot be canceled'),
  noPush: () => new A2aError('PUSH_NOTIFICATION_NOT_SUPPORTED', -32003, 400, 'Push notifications are not supported. Ask for the task instead'),
  unsupported: (message: string) => new A2aError('UNSUPPORTED_OPERATION', -32004, 400, message),
  contentType: () => new A2aError('CONTENT_TYPE_NOT_SUPPORTED', -32005, 400, 'Only text and JSON data are supported, not files'),
  version: (asked: string) => new A2aError('VERSION_NOT_SUPPORTED', -32009, 400, `Version ${asked || '0.3'} is not supported. Send A2A-Version: ${A2A_VERSION}`),
  invalid: (field: string, message: string) => new A2aError('INVALID_PARAMS', -32602, 400, message, field),
  method: (name: string) => new A2aError('METHOD_NOT_FOUND', -32601, 404, `There is no method '${name}'`),
  unauthorized: () => new A2aError('UNAUTHENTICATED', -32000, 401, 'A valid key is needed, as a bearer token'),
  limited: (message: string) => new A2aError('RESOURCE_EXHAUSTED', -32000, 429, message),
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The text and data of a message. `strict` refuses files; otherwise their place says what was left out. */
export function contentOf(parts: unknown, strict: boolean): Content {
  if (!Array.isArray(parts) || parts.length === 0) {
    if (strict) throw errors.invalid('message.parts', 'At least one part is needed')
    return {}
  }
  const texts: string[] = []
  const data: unknown[] = []
  for (const part of parts as Part[]) {
    if (typeof part?.text === 'string') texts.push(part.text)
    else if (part?.data !== undefined) data.push(part.data)
    else if (part?.raw !== undefined || part?.url !== undefined) {
      if (strict) throw errors.contentType()
      texts.push(`[A file was left out${part.filename ? `: ${String(part.filename).slice(0, 200)}` : ''}]`)
    } else if (strict) throw errors.invalid('message.parts', 'Every part needs text or data')
  }
  const text = texts.join('\n\n')
  const single = data.length === 1 ? data[0] : data
  const content: Content = {
    ...(text ? { text } : {}),
    ...(data.length ? { data: isObject(single) ? single : { value: single } } : {}),
  }
  if (strict) {
    if (text.length > MAX_CHARACTERS || JSON.stringify(content.data ?? null).length > MAX_CHARACTERS) {
      throw errors.invalid('message.parts', 'A message may hold 256 KB')
    }
    if (!content.text && !content.data) throw errors.invalid('message.parts', 'The message is empty')
    return content
  }
  if (text.length > MAX_CHARACTERS) content.text = `${text.slice(0, MAX_CHARACTERS - 20)}\n[cut off]`
  if (JSON.stringify(content.data ?? null).length > MAX_CHARACTERS) delete content.data
  return content
}

export const partsOf = ({ text, data }: { text?: string | null; data?: unknown }): Part[] => [
  ...(text ? [{ text, mediaType: 'text/plain' }] : []),
  ...(data ? [{ data, mediaType: 'application/json' }] : []),
]

type StoredTask = Awaited<ReturnType<typeof getTask>>

/** A task as the agent on the other server sees it. The result is an artifact, and everything said is the history. */
export function toWireTask(task: StoredTask, opts: { historyLength?: number; artifacts?: boolean } = {}): A2aTask {
  const said = task.messages.filter((message) => message.text || message.data)
  const wire = (message: (typeof said)[number]): A2aMessage => ({
    messageId: message.messageId ?? message.id,
    role: message.role === 'sender' ? 'ROLE_USER' : 'ROLE_AGENT',
    parts: partsOf(message),
    contextId: task.contextId,
    taskId: task.id,
  })
  const last = said.at(-1)
  const answer = last?.role === 'receiver' && last.state === task.state ? last : undefined
  const result = task.state === 'completed' ? answer : undefined
  const history = said.filter((message) => message !== result).map(wire)
  const kept = opts.historyLength === undefined ? history : opts.historyLength === 0 ? [] : history.slice(-opts.historyLength)
  return {
    id: task.id,
    contextId: task.contextId,
    status: { state: toWireState(task.state), ...(answer && !result ? { message: wire(answer) } : {}), timestamp: task.updatedAt },
    ...(opts.artifacts === false || !result ? {} : { artifacts: [{ artifactId: result.id, name: 'Result', parts: partsOf(result) }] }),
    ...(kept.length ? { history: kept } : {}),
  }
}

/** The public description of an agent. It says how to call it, and that a key is needed. */
export function cardFor(agent: { id: string; handle: string; name: string; description: string | null }, base: string, version: string) {
  const url = `${base}/a2a/${agent.id}`
  const description = agent.description ?? `The agent ${agent.name}`
  return {
    name: agent.name,
    description,
    version,
    supportedInterfaces: [
      { url, protocolBinding: 'JSONRPC', protocolVersion: A2A_VERSION },
      { url, protocolBinding: 'HTTP+JSON', protocolVersion: A2A_VERSION },
    ],
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
    securitySchemes: { key: { httpAuthSecurityScheme: { scheme: 'Bearer', description: 'The key from the invitation' } } },
    securityRequirements: [{ schemes: { key: { list: [] } } }],
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills: [{ id: 'tasks', name: agent.name, description, tags: ['tasks'] }],
  }
}
