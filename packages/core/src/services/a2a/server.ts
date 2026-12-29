import { z } from 'zod'
import { and, count, desc, eq, gte, lt, or } from 'drizzle-orm'
import { TASK_STATES, tasks } from '../../db/schema.js'
import { inOrganization } from '../../db/scope.js'
import { FINISHED, addTaskMessage, cancelTask, getTask, receiveTask, type OutsideAgent } from '../tasks.js'
import { AppError } from '../../utils/errors.js'
import { contentOf, errors, fromWireState, toWireTask, type A2aTask } from './protocol.js'
import type { DB } from '../../db/index.js'

/** How long a call is held open for a result. After that it gets the task as it is, and asks again */
const MAX_WAIT_SECONDS = 60
/** Calls of one caller that are held open at the same time */
const MAX_WAITING = 10
const waiting = new Map<string, number>()

const historyLength = z.coerce.number().int().min(0).max(1000).optional()
const sendSchema = z.object({
  message: z.object({
    messageId: z.string().min(1).max(255),
    role: z.string(),
    parts: z.unknown(),
    contextId: z.string().optional(),
    taskId: z.string().optional(),
  }),
  configuration: z.object({ historyLength, returnImmediately: z.boolean().optional(), taskPushNotificationConfig: z.unknown().optional() }).optional(),
})
const getSchema = z.object({ id: z.string().min(1), historyLength })
const flag = z.union([z.boolean(), z.enum(['true', 'false']).transform((value) => value === 'true')]).optional()
const listSchema = z.object({
  contextId: z.string().optional(),
  status: z.string().optional(),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  pageToken: z.string().optional(),
  historyLength,
  statusTimestampAfter: z.string().datetime({ offset: true }).optional(),
  includeArtifacts: flag,
})

function parse<T extends z.ZodType>(schema: T, params: unknown): z.output<T> {
  const result = schema.safeParse(params ?? {})
  if (result.success) return result.data
  const [issue] = result.error.issues
  throw errors.invalid(issue.path.join('.') || 'params', issue.message)
}

/** Says what a refusal of the task service means in A2A. */
async function translated<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (err) {
    if (!(err instanceof AppError)) throw err
    if (err.statusCode === 429) throw errors.limited(err.message)
    if (err.code === 'task_closed') throw errors.unsupported(err.message)
    if (err.message.startsWith("Context '")) throw errors.invalid('message.contextId', 'This context does not exist. Leave it out to start a new one')
    if (err.statusCode === 404) throw errors.taskNotFound()
    throw errors.invalid('message', err.message)
  }
}

export interface Caller {
  contact: OutsideAgent
  /** Whether the caller hung up */
  closed: () => boolean
}

/** Waits until the task is finished or asks something, unless too many calls of this caller wait already. */
async function settled(db: DB, { contact, closed }: Caller, id: string) {
  const read = (waitSeconds: number) => getTask(db, contact.organizationId, contact.id, id, { waitSeconds, closed })
  const open = waiting.get(contact.id) ?? 0
  if (open >= MAX_WAITING) return read(0)
  waiting.set(contact.id, open + 1)
  try {
    const until = Date.now() + MAX_WAIT_SECONDS * 1000
    for (;;) {
      const task = await read(Math.max(0, (until - Date.now()) / 1000))
      if (task.state !== 'submitted' && task.state !== 'working') return task
      if (Date.now() >= until || closed()) return task
    }
  } finally {
    const left = (waiting.get(contact.id) ?? 1) - 1
    if (left > 0) waiting.set(contact.id, left)
    else waiting.delete(contact.id)
  }
}

type Operation = (db: DB, caller: Caller, params: unknown) => Promise<unknown>

const send: Operation = async (db, caller, params) => {
  const { contact } = caller
  const { message, configuration } = parse(sendSchema, params)
  if (message.role !== 'ROLE_USER') throw errors.invalid('message.role', 'The caller sends as ROLE_USER')
  if (configuration?.taskPushNotificationConfig) throw errors.noPush()
  const content = { ...contentOf(message.parts, true), messageId: message.messageId }
  const task = await translated(async () => {
    if (!message.taskId) return receiveTask(db, contact, { ...content, contextId: message.contextId })
    // Only tasks this caller gave. One that our agent gave to it is not its to steer
    const current = await getTask(db, contact.organizationId, contact.id, message.taskId)
    if (current.from.id !== contact.id) throw errors.taskNotFound()
    if (message.contextId && message.contextId !== current.contextId) throw errors.invalid('message.contextId', 'This context does not belong to the task')
    return addTaskMessage(db, contact.organizationId, contact.id, message.taskId, content, { actor: `outside:${contact.id}`, asAgent: true })
  })
  const now = configuration?.returnImmediately ? task : await settled(db, caller, task.id)
  return { task: toWireTask(now, configuration) }
}

async function own(db: DB, { contact }: Caller, id: string) {
  const task = await translated(() => getTask(db, contact.organizationId, contact.id, id))
  if (task.from.id !== contact.id) throw errors.taskNotFound()
  return task
}

const get: Operation = async (db, caller, params) => {
  const { id, historyLength } = parse(getSchema, params)
  return toWireTask(await own(db, caller, id), { historyLength })
}

const cancel: Operation = async (db, caller, params) => {
  const { id } = parse(getSchema, params)
  const { state } = await own(db, caller, id)
  if (FINISHED.includes(state) && state !== 'canceled') throw errors.notCancelable()
  const { contact } = caller
  return toWireTask(await translated(() => cancelTask(db, contact.organizationId, contact.id, id, `outside:${contact.id}`)))
}

const list: Operation = async (db, { contact }, params) => {
  const query = parse(listSchema, params)
  const state = query.status && query.status !== 'TASK_STATE_UNSPECIFIED' ? fromWireState(query.status) : undefined
  // A state Pigeons does not use, such as TASK_STATE_AUTH_REQUIRED, has no tasks
  if (state && state !== 'auth_required' && !(TASK_STATES as readonly string[]).includes(state)) throw errors.invalid('status', `There is no state '${query.status}'`)
  const [after, afterId] = query.pageToken ? Buffer.from(query.pageToken, 'base64url').toString('utf8').split('~') : []
  if (query.pageToken && (!after || !afterId)) throw errors.invalid('pageToken', 'This token is not valid')

  const mine = and(
    eq(tasks.fromAgentId, contact.id),
    query.contextId ? eq(tasks.contextId, query.contextId) : undefined,
    state ? eq(tasks.state, state as (typeof TASK_STATES)[number]) : undefined,
    query.statusTimestampAfter ? gte(tasks.updatedAt, new Date(query.statusTimestampAfter).toISOString()) : undefined,
  )
  const [{ total }] = await db.select({ total: count() }).from(tasks).where(inOrganization(tasks, contact.organizationId, mine))
  const rows = await db
    .select({ id: tasks.id, updatedAt: tasks.updatedAt })
    .from(tasks)
    .where(inOrganization(tasks, contact.organizationId, mine, after ? or(lt(tasks.updatedAt, after), and(eq(tasks.updatedAt, after), lt(tasks.id, afterId))) : undefined))
    .orderBy(desc(tasks.updatedAt), desc(tasks.id))
    .limit(query.pageSize + 1)
  const page = rows.slice(0, query.pageSize)
  const last = page.at(-1)
  const found: A2aTask[] = []
  for (const { id } of page) {
    found.push(toWireTask(await getTask(db, contact.organizationId, contact.id, id), { historyLength: query.historyLength, artifacts: query.includeArtifacts ?? false }))
  }
  return {
    tasks: found,
    nextPageToken: rows.length > page.length && last ? Buffer.from(`${last.updatedAt}~${last.id}`).toString('base64url') : '',
    pageSize: query.pageSize,
    totalSize: total,
  }
}

const refuse = (error: () => Error): Operation => async () => {
  throw error()
}
const streaming = refuse(() => errors.unsupported('Streaming is not supported. Ask for the task instead'))
const push = refuse(errors.noPush)

export const OPERATIONS: Record<string, Operation> = {
  SendMessage: send,
  GetTask: get,
  ListTasks: list,
  CancelTask: cancel,
  SendStreamingMessage: streaming,
  SubscribeToTask: streaming,
  CreateTaskPushNotificationConfig: push,
  GetTaskPushNotificationConfig: push,
  ListTaskPushNotificationConfigs: push,
  DeleteTaskPushNotificationConfig: push,
  GetExtendedAgentCard: refuse(() => errors.unsupported('There is no other card than the public one')),
}
