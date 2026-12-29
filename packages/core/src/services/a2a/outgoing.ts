import { createHash } from 'node:crypto'
import { and, asc, eq, inArray, like, notInArray, sql } from 'drizzle-orm'
import { taskMessages, tasks } from '../../db/schema.js'
import { inOrganization } from '../../db/scope.js'
import { FINISHED, WORKER_STATES, addTaskMessage, planSync, type OutsideAgent, type WorkerState } from '../tasks.js'
import { ConflictError } from '../../utils/errors.js'
import { CallError, cancelRemoteTask, fetchTask, requireReachable, sendMessage } from './client.js'
import { contactById, credentialOf } from './contacts.js'
import { contentOf, fromWireState, partsOf, type A2aMessage, type A2aTask } from './protocol.js'
import type { DB } from '../../db/index.js'

/** Seconds until the next question. The last one repeats */
const ASK_AFTER = [2, 3, 5, 10, 20, 30, 60]
/** Seconds between attempts to reach a server that does not answer at all */
const RETRY_AFTER = [5, 15, 60, 300, 900, 1800, 3600]
const KEY_REFUSED = 'The other server no longer accepts the key of our agent. The operator has to ask for a new one'
/** Without any news for this long, a task is given up */
const MAX_SILENCE_MS = 7 * 24 * 60 * 60 * 1000

type Task = typeof tasks.$inferSelect

const find = async (db: DB, organizationId: string, id: string): Promise<Task | undefined> =>
  (await db.select().from(tasks).where(inOrganization(tasks, organizationId, eq(tasks.id, id))).limit(1))[0]

const note = (db: DB, task: Task, values: Partial<Pick<Task, 'remoteTaskId' | 'remoteContextId' | 'remoteStamp'>>) =>
  // What was heard is not news for our own agent, so the task keeps its time
  db.update(tasks).set({ ...values, updatedAt: sql`${tasks.updatedAt}` }).where(inOrganization(tasks, task.organizationId, eq(tasks.id, task.id)))

/** Writes down what the other agent did, as if it had called us. */
async function record(db: DB, task: Task, contact: Pick<OutsideAgent, 'id'>, state: WorkerState, content: { text?: string; data?: Record<string, unknown> }) {
  const now = await find(db, task.organizationId, task.id)
  if (!now || FINISHED.includes(now.state)) return
  if (state === 'working' && now.state === 'working') return
  try {
    await addTaskMessage(db, task.organizationId, contact.id, task.id, { ...content, state }, { actor: `outside:${contact.id}`, asAgent: false })
  } catch (err) {
    // Our agent canceled it at the same moment
    if (!(err instanceof ConflictError)) throw err
  }
}

const fail = (db: DB, task: Task, contact: Pick<OutsideAgent, 'id'>, text: string) => record(db, task, contact, 'failed', { text })

/** Takes over what the other server says about a task. */
async function apply(db: DB, task: Task, contact: OutsideAgent, remote: A2aTask): Promise<void> {
  const heard = fromWireState(remote.status?.state)
  const lastSaid = remote.history?.filter(({ role }) => role === 'ROLE_AGENT').at(-1)?.parts
  const parts = heard === 'completed' ? (remote.artifacts?.flatMap((artifact) => artifact.parts ?? []) ?? []) : []
  const content = contentOf(parts.length ? parts : (remote.status?.message?.parts ?? (heard === 'working' || heard === 'submitted' ? [] : lastSaid)), false)
  const stamp = createHash('sha256').update(JSON.stringify([heard, remote.status?.message?.messageId, content])).digest('hex')
  const [known] = await db.select({ stamp: tasks.remoteStamp }).from(tasks).where(inOrganization(tasks, task.organizationId, eq(tasks.id, task.id))).limit(1)
  if (known?.stamp === stamp) return

  if (heard === 'auth_required') {
    // Our agent has no credentials to give, and must not be asked for any
    await fail(db, task, contact, 'The other agent asks for more access, which Pigeons does not give')
  } else if (heard === 'canceled') {
    await fail(db, task, contact, content.text ?? 'The other agent canceled the task')
  } else if (heard === 'input_required') {
    await record(db, task, contact, 'input_required', content.text || content.data ? content : { text: 'The other agent needs more information, but did not say what' })
  } else if ((WORKER_STATES as readonly string[]).includes(heard)) {
    await record(db, task, contact, heard as WorkerState, heard === 'working' ? {} : content)
  }
  await note(db, task, { remoteStamp: stamp })
}

/** Sends what our agent wrote, then asks for news, until the task is finished. Runs as a job. */
export async function syncTask(db: DB, payload: { organizationId: string; taskId: string; attempt?: number }): Promise<void> {
  const { organizationId, taskId, attempt = 0 } = payload
  let task = await find(db, organizationId, taskId)
  if (!task) return
  const contact = await contactById(db, organizationId, task.toAgentId)
  if (!contact?.endpoint) return
  const { endpoint } = contact
  const later = (seconds: number[]) => planSync(db, organizationId, taskId, seconds[Math.min(attempt, seconds.length - 1)], attempt + 1)

  let key: string | null
  try {
    key = credentialOf(contact)
  } catch {
    await fail(db, task, contact, 'The key for this agent cannot be read on this server any more. The operator has to add it again')
    return
  }

  if (task.state === 'canceled') {
    // Told once. The other side may finish anyway, and nobody listens any more
    if (task.remoteTaskId && task.remoteStamp !== 'canceled') {
      await note(db, task, { remoteStamp: 'canceled' })
      await cancelRemoteTask(endpoint, key, task.remoteTaskId).catch(() => {})
    }
    return
  }
  if (FINISHED.includes(task.state)) return

  const waiting = await db
    .select()
    .from(taskMessages)
    .where(inOrganization(taskMessages, organizationId, eq(taskMessages.taskId, taskId), inArray(taskMessages.delivery, ['pending', 'sending'])))
    .orderBy(asc(taskMessages.createdAt))
  const mark = (id: string, delivery: 'pending' | 'sending' | 'sent') =>
    db.update(taskMessages).set({ delivery }).where(inOrganization(taskMessages, organizationId, eq(taskMessages.id, id)))

  for (const message of waiting) {
    if (message.delivery === 'sending') {
      await fail(db, task, contact, 'The connection was cut while this was sent. The other agent may have received it')
      return
    }
    const outgoing: A2aMessage = {
      messageId: message.id, role: 'ROLE_USER', parts: partsOf(message),
      ...(task.remoteTaskId ? { taskId: task.remoteTaskId } : {}),
      ...(task.remoteContextId ? { contextId: task.remoteContextId } : {}),
    }
    try {
      if (contact.cardUrl) await requireReachable(contact.cardUrl)
      // Marked first: after a crash nobody knows whether it arrived, and it must not be sent twice
      await mark(message.id, 'sending')
      const reply = await sendMessage(endpoint, key, outgoing)
      await mark(message.id, 'sent')
      if (reply.message) {
        await record(db, task, contact, 'completed', contentOf(reply.message.parts, false))
        return
      }
      const remote = reply.task!
      await note(db, task, { remoteTaskId: String(remote.id).slice(0, 500), remoteContextId: remote.contextId ? String(remote.contextId).slice(0, 500) : null })
      task = (await find(db, organizationId, taskId))!
      await apply(db, task, contact, remote)
    } catch (err) {
      if (!(err instanceof CallError)) throw err
      if (err.kind === 'not_sent' && attempt < RETRY_AFTER.length) {
        await mark(message.id, 'pending')
        await later(RETRY_AFTER)
        return
      }
      await fail(
        db, task, contact,
        err.kind === 'unknown'
          ? 'The other server did not answer. The agent there may have received this, so it was not sent again'
          : err.kind === 'not_sent' ? `The other server cannot be reached: ${err.message}`
          : err.kind === 'denied' ? KEY_REFUSED : `The other agent refused this: ${err.message}`,
      )
      return
    }
  }

  task = await find(db, organizationId, taskId)
  if (!task || FINISHED.includes(task.state) || !task.remoteTaskId) return
  if (waiting.length > 0) {
    await planSync(db, organizationId, taskId, ASK_AFTER[0], 1)
    return
  }
  // While our agent owes an answer there is nothing to ask for
  if (task.state === 'input_required') return
  try {
    await apply(db, task, contact, await fetchTask(endpoint, key, task.remoteTaskId))
  } catch (err) {
    if (!(err instanceof CallError)) throw err
    if (err.kind === 'not_found' || err.kind === 'denied') {
      await fail(db, task, contact, err.kind === 'denied' ? KEY_REFUSED : 'The other server does not know this task any more')
      return
    }
  }
  task = await find(db, organizationId, taskId)
  if (!task || FINISHED.includes(task.state) || task.state === 'input_required') return
  if (Date.now() - new Date(task.updatedAt).getTime() > MAX_SILENCE_MS) {
    await fail(db, task, contact, 'The other agent did not finish within a week')
    return
  }
  await later(ASK_AFTER)
}

/** Continues with tasks that were open when the server stopped. */
export async function resumeSyncs(db: DB): Promise<void> {
  const open = await db
    .select({ id: tasks.id, organizationId: tasks.organizationId })
    .from(tasks)
    // cross-organization: startup over every organization
    .where(and(like(tasks.toAgentId, 'oag_%'), notInArray(tasks.state, FINISHED)))
  for (const task of open) await planSync(db, task.organizationId, task.id, 1)
}
