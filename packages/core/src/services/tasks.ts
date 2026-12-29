import { and, asc, count, desc, eq, gte, inArray, notInArray, or, sql } from 'drizzle-orm'
import type { InferSelectModel } from 'drizzle-orm'
import { agents, taskMessages, tasks, type TaskState } from '../db/schema.js'
import { inOrganization } from '../db/scope.js'
import { audit } from './audit.js'
import { DEFAULT_LIMITS, agentsMayTalk } from './policy.js'
import { planNotice } from './slack/notices.js'
import { fireWebhooks, type WebhookEvent } from './webhook-service.js'
import { afterCursor, encodeCursor } from '../utils/cursor.js'
import { isUniqueViolation } from '../utils/db-errors.js'
import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js'
import { generateId } from '../utils/id.js'
import type { DB } from '../db/index.js'

type Agent = InferSelectModel<typeof agents>
type Task = InferSelectModel<typeof tasks>
type TaskMessage = InferSelectModel<typeof taskMessages>
type Role = 'sent' | 'received'

export const FINISHED: TaskState[] = ['completed', 'failed', 'rejected', 'canceled']
/** States the agent that does the work can move a task to */
export const WORKER_STATES = ['working', 'input_required', 'completed', 'failed', 'rejected'] as const
export type WorkerState = (typeof WORKER_STATES)[number]

const HOUR = 60 * 60 * 1000
/** The order rows were stored in, for messages of the same millisecond */
const written = sql`rowid`

export interface Content {
  text?: string
  data?: Record<string, unknown>
  /** The sender's own id, which makes sending the same message again safe */
  messageId?: string
}

/** Who acts, and whether with the agent's own key. Limits hold back an agent, not an operator. */
export interface TaskActor {
  actor: string
  asAgent: boolean
}

async function agentById(db: DB, organizationId: string, id: string): Promise<Agent> {
  const [agent] = await db.select().from(agents).where(inOrganization(agents, organizationId, eq(agents.id, id))).limit(1)
  if (!agent) throw new NotFoundError('Agent', id)
  return agent
}

async function presentAll(db: DB, organizationId: string, rows: Task[]) {
  const ids = [...new Set(rows.flatMap((task) => [task.fromAgentId, task.toAgentId]))]
  const named = ids.length
    ? await db.select({ id: agents.id, handle: agents.handle }).from(agents).where(inOrganization(agents, organizationId, inArray(agents.id, ids)))
    : []
  const handles = new Map(named.map((agent) => [agent.id, agent.handle]))
  const party = (id: string) => ({ id, handle: handles.get(id) ?? null })
  return rows.map(({ fromAgentId, toAgentId, ...task }) => ({
    ...task,
    from: party(fromAgentId),
    to: party(toAgentId),
    /** Another agent of the same organization wrote it. That says who, not that the content is safe */
    trust: 'internal' as const,
  }))
}

async function present(db: DB, organizationId: string, task: Task) {
  const [presented] = await presentAll(db, organizationId, [task])
  const messages = await db
    .select()
    .from(taskMessages)
    .where(inOrganization(taskMessages, organizationId, eq(taskMessages.taskId, task.id)))
    .orderBy(asc(taskMessages.createdAt), written)
  return {
    ...presented,
    messages: messages.map(({ organizationId: _organization, taskId: _task, agentId, ...message }) => ({
      ...message,
      role: agentId === task.fromAgentId ? ('sender' as const) : ('receiver' as const),
    })),
  }
}

/** A task as one of its two agents sees it. To any other agent it does not exist. */
async function findTask(db: DB, organizationId: string, agentId: string, id: string): Promise<Task> {
  const [task] = await db
    .select()
    .from(tasks)
    .where(inOrganization(tasks, organizationId, eq(tasks.id, id), or(eq(tasks.fromAgentId, agentId), eq(tasks.toAgentId, agentId))))
    .limit(1)
  if (!task) throw new NotFoundError('Task', id)
  return task
}

/** Tells one of the two agents. Only ids and the state go out. */
async function tell(db: DB, task: Task, agentId: string, event: WebhookEvent, state: TaskState) {
  await fireWebhooks(db, task.organizationId, event, { agent_id: agentId, task_id: task.id, context_id: task.contextId, state })
}

/** The agents this one can give tasks to. */
export async function listDirectory(db: DB, organizationId: string, agentId: string) {
  const agent = await agentById(db, organizationId, agentId)
  const everyone = await db.select().from(agents).where(inOrganization(agents, organizationId)).orderBy(asc(agents.handle))
  const reachable = await agentsMayTalk(db, agent, everyone)
  return {
    data: everyone.filter((other) => reachable.has(other.id)).map(({ handle, name, description }) => ({ handle, name, description })),
  }
}

async function refuse(db: DB, agent: Agent, actor: string, target: string, code: string, message: string, task?: Task): Promise<never> {
  await audit(db, agent.organizationId, { actor, action: 'task.refused', agentId: agent.id, target, detail: { code, task: task?.id } })
  await fireWebhooks(db, agent.organizationId, 'task.limit_reached', { agent_id: agent.id, code, ...(task ? { task_id: task.id } : {}) })
  throw new AppError('rate_limit_error', message, code, 429)
}

async function requireRoomForTask(db: DB, from: Agent, to: Agent, actor: string) {
  const limits = { ...DEFAULT_LIMITS, ...from.limits }
  const recent = await db
    .select({ to: tasks.toAgentId, total: count() })
    .from(tasks)
    .where(inOrganization(tasks, from.organizationId, eq(tasks.fromAgentId, from.id), gte(tasks.createdAt, new Date(Date.now() - HOUR).toISOString())))
    .groupBy(tasks.toAgentId)
  if ((recent.find((row) => row.to === to.id)?.total ?? 0) >= limits.tasksPerAgentPerHour) {
    await refuse(db, from, actor, to.handle, 'agent_task_limit', `This agent has given ${to.handle} ${limits.tasksPerAgentPerHour} tasks in the last hour`)
  }
  if (recent.reduce((sum, row) => sum + row.total, 0) >= limits.tasksPerHour) {
    await refuse(db, from, actor, to.handle, 'task_limit', `This agent has given out ${limits.tasksPerHour} tasks in the last hour`)
  }
}

/** The message an agent already sent under this id, if any. */
async function earlier(db: DB, organizationId: string, agentId: string, messageId: string | undefined): Promise<TaskMessage | undefined> {
  if (!messageId) return undefined
  const [message] = await db
    .select()
    .from(taskMessages)
    .where(inOrganization(taskMessages, organizationId, eq(taskMessages.agentId, agentId), eq(taskMessages.messageId, messageId)))
    .limit(1)
  return message
}

const reused = (messageId: string) =>
  new ConflictError(`The messageId '${messageId}' was already used for something else`, 'message_id_reused')

const sameContent = (message: TaskMessage, content: Content) =>
  (message.text ?? '') === (content.text ?? '') && JSON.stringify(message.data ?? null) === JSON.stringify(content.data ?? null)

export async function createTask(
  db: DB,
  organizationId: string,
  fromAgentId: string,
  input: Content & { to: string; contextId?: string },
  { actor, asAgent }: TaskActor,
) {
  const from = await agentById(db, organizationId, fromAgentId)
  if (from.status === 'paused') throw new ForbiddenError('This agent is paused', 'agent_paused')
  if (!input.text && !input.data) throw new ValidationError('Either text or data is required')

  const byId = input.to.startsWith('agt_') ? eq(agents.id, input.to) : eq(agents.handle, input.to)
  const [to] = await db.select().from(agents).where(inOrganization(agents, organizationId, byId)).limit(1)
  if (to?.id === from.id) throw new ValidationError('An agent cannot give itself a task')
  // An agent that may not be reached looks the same as one that does not exist
  if (!to || !(await agentsMayTalk(db, from, [to])).has(to.id)) {
    if (to) await audit(db, organizationId, { actor, action: 'task.refused', agentId: from.id, target: to.handle, detail: { code: 'agent_blocked' } })
    throw new NotFoundError('Agent', input.to)
  }

  /** A repeated request answers with the task it made the first time. */
  const repeated = async () => {
    const message = await earlier(db, organizationId, from.id, input.messageId)
    if (!message) return null
    const task = await findTask(db, organizationId, from.id, message.taskId)
    const [first] = await db
      .select({ id: taskMessages.id })
      .from(taskMessages)
      .where(inOrganization(taskMessages, organizationId, eq(taskMessages.taskId, task.id)))
      .orderBy(asc(taskMessages.createdAt), written)
      .limit(1)
    if (first?.id !== message.id || task.toAgentId !== to.id || !sameContent(message, input)) throw reused(input.messageId!)
    return present(db, organizationId, task)
  }
  const before = await repeated()
  if (before) return before

  if (input.contextId) {
    const mine = or(eq(tasks.fromAgentId, from.id), eq(tasks.toAgentId, from.id))
    const [known] = await db.select({ id: tasks.id }).from(tasks).where(inOrganization(tasks, organizationId, eq(tasks.contextId, input.contextId), mine)).limit(1)
    if (!known) throw new NotFoundError('Context', input.contextId)
  }
  if (asAgent) await requireRoomForTask(db, from, to, actor)

  const id = generateId('task')
  const messageRow = generateId('taskMessage')
  try {
    await db.batch([
      db.insert(tasks).values({
        id, organizationId, contextId: input.contextId ?? generateId('taskContext'), fromAgentId: from.id, toAgentId: to.id,
        summary: (input.text ?? JSON.stringify(input.data)).slice(0, 200),
      }),
      db.insert(taskMessages).values({
        id: messageRow, organizationId, taskId: id, agentId: from.id, messageId: input.messageId ?? null,
        text: input.text ?? null, data: input.data ?? null, state: 'submitted',
      }),
    ])
  } catch (err) {
    // The same request arrived twice at the same moment, and the other one was first
    const winner = isUniqueViolation(err, 'task_messages') ? await repeated() : null
    if (winner) return winner
    throw err
  }
  const task = await findTask(db, organizationId, from.id, id)
  await audit(db, organizationId, { actor, action: 'task.created', agentId: from.id, target: to.handle, detail: { task: id } })
  await tell(db, task, to.id, 'task.received', 'submitted')
  await planNotice(db, organizationId, from.id, 'tasks', messageRow)
  return present(db, organizationId, task)
}

/**
 * Moves a task on, but only from the state it was read in. When two copies of an agent take the same task, one of
 * them finds it changed.
 */
async function move(db: DB, task: Task, state: TaskState): Promise<void> {
  const moved = await db
    .update(tasks)
    .set({ state })
    .where(inOrganization(tasks, task.organizationId, eq(tasks.id, task.id), eq(tasks.state, task.state)))
    .returning({ id: tasks.id })
  if (moved.length === 0) throw new ConflictError('This task changed at the same moment. Read it again', 'task_changed')
}

export async function addTaskMessage(
  db: DB,
  organizationId: string,
  agentId: string,
  taskId: string,
  input: Content & { state?: WorkerState },
  { actor, asAgent }: TaskActor,
) {
  const task = await findTask(db, organizationId, agentId, taskId)
  const isWorker = task.toAgentId === agentId
  const hasContent = Boolean(input.text || input.data)
  if (input.state && !isWorker) throw new ForbiddenError('Only the agent doing the task can set its state', 'not_the_receiver')
  if (!hasContent && !input.state) throw new ValidationError('Either text or data is required')
  if (!hasContent && input.state === 'input_required') throw new ValidationError('Say what you need to know in text or data')

  const before = await earlier(db, organizationId, agentId, input.messageId)
  if (before) {
    if (before.taskId !== task.id || !sameContent(before, input) || (input.state && before.state !== input.state)) throw reused(input.messageId!)
    return present(db, organizationId, task)
  }
  if (FINISHED.includes(task.state)) {
    throw new ConflictError(`This task is ${task.state}. Send a new one, with its contextId to continue`, 'task_closed')
  }
  if (!hasContent && input.state === 'working' && task.state === 'working') {
    throw new ConflictError('This task was already taken', 'task_taken')
  }

  // Answering a question puts the task back in line, so exactly one copy of the other agent picks it up again
  const state: TaskState = isWorker
    ? (input.state ?? (task.state === 'submitted' ? 'working' : task.state))
    : task.state === 'input_required' ? 'submitted' : task.state

  // The limit stops two agents that keep answering each other. Ending the task is always possible
  if (asAgent && !FINISHED.includes(state)) {
    const agent = await agentById(db, organizationId, agentId)
    const { messagesPerTask } = { ...DEFAULT_LIMITS, ...agent.limits }
    const [{ total }] = await db.select({ total: count() }).from(taskMessages).where(inOrganization(taskMessages, organizationId, eq(taskMessages.taskId, task.id)))
    if (total >= messagesPerTask) {
      await refuse(db, agent, actor, task.id, 'task_message_limit', `This task has ${total} messages, which is the limit. It can only be finished or canceled`, task)
    }
  }

  await move(db, task, state)
  const messageRow = generateId('taskMessage')
  try {
    await db.insert(taskMessages).values({
      id: messageRow, organizationId, taskId: task.id, agentId, messageId: input.messageId ?? null,
      text: input.text ?? null, data: input.data ?? null, state: input.state ?? (state !== task.state ? state : null),
    })
  } catch (err) {
    if (!isUniqueViolation(err, 'task_messages')) throw err
    return present(db, organizationId, await findTask(db, organizationId, agentId, taskId))
  }
  if (FINISHED.includes(state)) {
    await audit(db, organizationId, { actor, action: `task.${state}`, agentId, target: task.id })
  }
  await tell(db, task, isWorker ? task.fromAgentId : task.toAgentId, 'task.updated', state)
  // Posted by the app of the agent that gave the task, so a conversation shows up once
  if (hasContent) await planNotice(db, organizationId, task.fromAgentId, 'tasks', messageRow)
  return present(db, organizationId, await findTask(db, organizationId, agentId, taskId))
}

/** The agent that gave the task no longer needs it. */
export async function cancelTask(db: DB, organizationId: string, agentId: string, taskId: string, actor: string) {
  const task = await findTask(db, organizationId, agentId, taskId)
  if (task.fromAgentId !== agentId) {
    throw new ForbiddenError('Only the agent that gave the task can cancel it. Set the state to rejected or failed instead', 'not_the_sender')
  }
  if (task.state === 'canceled') return present(db, organizationId, task)
  if (FINISHED.includes(task.state)) throw new ConflictError(`This task is ${task.state}`, 'task_closed')
  await move(db, task, 'canceled')
  await audit(db, organizationId, { actor, action: 'task.canceled', agentId, target: task.id })
  await tell(db, task, task.toAgentId, 'task.canceled', 'canceled')
  return present(db, organizationId, { ...task, state: 'canceled' })
}

interface Wait {
  waitSeconds?: number
  closed?: () => boolean
}

/** Reads until there is something to say, the time is up or the caller is gone. */
async function poll<T>({ waitSeconds, closed }: Wait, read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  const until = Date.now() + Math.min(waitSeconds ?? 0, 30) * 1000
  for (;;) {
    const value = await read()
    if (ready(value) || Date.now() >= until || closed?.()) return value
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, until - Date.now())))
  }
}

/** One task. Waiting ends when it is the calling agent's turn: a result or a question, or an answer for the receiver. */
export async function getTask(db: DB, organizationId: string, agentId: string, id: string, wait: Wait = {}) {
  const task = await poll(wait, () => findTask(db, organizationId, agentId, id), (current) => {
    if (FINISHED.includes(current.state)) return true
    return current.fromAgentId === agentId ? current.state === 'input_required' : current.state !== 'input_required'
  })
  return present(db, organizationId, task)
}

export async function listTasks(
  db: DB,
  organizationId: string,
  agentId: string,
  opts: { role?: Role; state?: TaskState; contextId?: string; limit?: number; cursor?: string } & Wait = {},
) {
  const limit = Math.min(opts.limit || 25, 100)
  const [sent, received] = [eq(tasks.fromAgentId, agentId), eq(tasks.toAgentId, agentId)]
  const rows = await poll(
    opts,
    () =>
      db
        .select()
        .from(tasks)
        .where(
          inOrganization(
            tasks,
            organizationId,
            opts.role === 'sent' ? sent : opts.role === 'received' ? received : or(sent, received),
            opts.state ? eq(tasks.state, opts.state) : undefined,
            opts.contextId ? eq(tasks.contextId, opts.contextId) : undefined,
            afterCursor(tasks, opts.cursor),
          ),
        )
        .orderBy(desc(tasks.createdAt), desc(tasks.id))
        .limit(limit + 1),
    (found) => found.length > 0,
  )
  const page = rows.slice(0, limit)
  const hasMore = rows.length > limit
  return { data: await presentAll(db, organizationId, page), has_more: hasMore, next_cursor: hasMore ? encodeCursor(page[page.length - 1]) : null }
}

/** Ends the open tasks of an agent that is being deleted, and tells the agents on the other side. */
export async function closeTasksOf(db: DB, organizationId: string, agentId: string): Promise<void> {
  const closed = await db
    .update(tasks)
    .set({ state: 'canceled' })
    .where(
      inOrganization(tasks, organizationId, and(or(eq(tasks.fromAgentId, agentId), eq(tasks.toAgentId, agentId)), notInArray(tasks.state, FINISHED))),
    )
    .returning()
  for (const task of closed) {
    await tell(db, task, task.fromAgentId === agentId ? task.toAgentId : task.fromAgentId, 'task.canceled', 'canceled')
  }
}
