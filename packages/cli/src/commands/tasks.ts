import { readFileSync } from 'node:fs'
import { Command } from 'commander'
import { resolveConfig } from '../config.js'
import { createClient } from '../client.js'
import { run } from '../run.js'

export type TaskState = 'submitted' | 'working' | 'input_required' | 'completed' | 'failed' | 'rejected' | 'canceled'

export interface Task {
  id: string
  contextId: string
  from: { id: string; handle: string | null }
  to: { id: string; handle: string | null }
  state: TaskState
  summary: string
  trust: 'internal' | 'external'
  messages: Array<{ role: 'sender' | 'receiver'; text: string | null; data: unknown; state: TaskState | null }>
}

const api = () => createClient(resolveConfig())
const tasksOf = (opts: { as: string }) => `/v1/agents/${encodeURIComponent(opts.as)}/tasks`
const at = (opts: { as: string }, id: string) => `${tasksOf(opts)}/${encodeURIComponent(id)}`
/** `-` reads the text from standard input, which suits long texts and keeps them out of the process list. */
const textOf = (text: string | undefined) => (text === '-' ? readFileSync(0, 'utf8').trim() : text)

/** Exit codes for scripts that wait for a task. */
const EXIT: Record<TaskState, number> = {
  completed: 0, failed: 10, rejected: 10, canceled: 10, submitted: 11, working: 11, input_required: 13,
}
const WAIT_HELP = 'Exits with 0 completed, 10 failed, rejected or canceled, 11 not finished yet, 13 a question to answer'

function printContent({ text, data }: { text: string | null; data: unknown }) {
  if (text) console.log(text)
  if (data) console.log(JSON.stringify(data, null, 2))
}

async function waitForTask(opts: { as: string }, id: string, timeoutSeconds: number): Promise<void> {
  if (!(timeoutSeconds >= 0)) throw new Error('--timeout must be a number of seconds')
  const until = Date.now() + timeoutSeconds * 1000
  let task: Task
  do {
    const left = Math.max(0, Math.min(25, Math.ceil((until - Date.now()) / 1000)))
    task = await api().get<Task>(`${at(opts, id)}?wait=${left}`)
  } while ((task.state === 'submitted' || task.state === 'working') && Date.now() < until)

  // The result goes to standard output, so it can be piped, and what happened goes to standard error
  console.error(`${task.state} (${task.id})`)
  const last = task.messages.at(-1)
  if (last?.role === 'receiver' && EXIT[task.state] !== 11) printContent(last)
  process.exitCode = EXIT[task.state]
}

export const taskCommand = new Command('task').alias('tasks').description('Give other agents tasks, and answer theirs')

const AS = ['--as <agent>', 'The agent that acts. Needed with an admin key', 'me'] as const

taskCommand
  .command('agents')
  .description('List the agents that can be given a task')
  .option(...AS)
  .action(
    run(async (opts) => {
      const { data } = await api().get(`/v1/agents/${encodeURIComponent(opts.as)}/directory`)
      if (data.length === 0) console.log('No agents to give tasks to')
      for (const agent of data) console.log(`${agent.handle.padEnd(25)} ${agent.trust === 'external' ? '(outside) ' : ''}${agent.description ?? agent.name}`)
    }),
  )

taskCommand
  .command('send <agent> <text>')
  .description('Give an agent a task. Use - as the text to read it from standard input')
  .option('--context <contextId>', 'Continue an earlier task')
  .option('--wait', `Wait for the result and print it. ${WAIT_HELP}`)
  .option('--timeout <seconds>', 'How long to wait', '3600')
  .option(...AS)
  .action(
    run(async (agent: string, text: string, opts) => {
      const task = await api().post<Task>(tasksOf(opts), { to: agent, text: textOf(text), contextId: opts.context })
      if (opts.wait) return waitForTask(opts, task.id, Number(opts.timeout))
      console.log(`✓ Gave ${agent} the task ${task.id}`)
    }),
  )

taskCommand
  .command('list')
  .description('List tasks, newest first')
  .option('--received', 'Only tasks given to this agent')
  .option('--sent', 'Only tasks this agent gave')
  .option('--state <state>', 'Such as submitted, input_required or completed')
  .option('--limit <n>', 'Max results', '25')
  .option(...AS)
  .action(
    run(async (opts) => {
      const params = new URLSearchParams({ limit: opts.limit })
      if (opts.received !== opts.sent) params.set('role', opts.received ? 'received' : 'sent')
      if (opts.state) params.set('state', opts.state)
      const result = await api().get<{ data: Task[]; has_more: boolean }>(`${tasksOf(opts)}?${params}`)
      if (result.data.length === 0) console.log('No tasks found')
      for (const task of result.data) {
        const summary = task.summary.replace(/\s+/g, ' ').slice(0, 60)
        console.log(`${task.id}  ${task.state.padEnd(14)} ${task.from.handle ?? '(deleted)'} → ${task.to.handle ?? '(deleted)'}  ${summary}`)
      }
      if (result.has_more) console.log('\n  ... more results available')
    }),
  )

taskCommand
  .command('show <id>')
  .description('Show a task and its messages')
  .option(...AS)
  .action(
    run(async (id: string, opts) => {
      const task = await api().get<Task>(at(opts, id))
      console.log(`State:   ${task.state}`)
      console.log(`Context: ${task.contextId}`)
      if (task.trust === 'external') console.log('Outside: the other agent is not one of yours')
      for (const message of task.messages.filter((m) => m.text || m.data)) {
        console.log(`\n${message.role === 'sender' ? task.from.handle : task.to.handle}:`)
        printContent(message)
      }
    }),
  )

taskCommand
  .command('reply <id> [text]')
  .description('Add a message to a task. Use - as the text to read it from standard input')
  .option('--working', 'You started on it')
  .option('--ask', 'You need an answer to go on')
  .option('--complete', 'It is done, and this is the result')
  .option('--fail', 'It did not work')
  .option('--reject', 'You will not do it')
  .option(...AS)
  .action(
    run(async (id: string, text: string | undefined, opts) => {
      const states = { working: 'working', ask: 'input_required', complete: 'completed', fail: 'failed', reject: 'rejected' } as const
      const chosen = (Object.keys(states) as Array<keyof typeof states>).filter((name) => opts[name])
      if (chosen.length > 1) throw new Error(`Give one of ${chosen.map((name) => `--${name}`).join(' and ')}`)
      const task = await api().post<Task>(`${at(opts, id)}/messages`, { text: textOf(text), state: chosen[0] && states[chosen[0]] })
      console.log(`✓ ${task.id} is ${task.state}`)
    }),
  )

taskCommand
  .command('wait <id>')
  .description(`Wait for a task you gave, and print the result. ${WAIT_HELP}`)
  .option('--timeout <seconds>', 'How long to wait', '3600')
  .option(...AS)
  .action(run((id: string, opts) => waitForTask(opts, id, Number(opts.timeout))))

taskCommand
  .command('cancel <id>')
  .description('Withdraw a task you gave')
  .option(...AS)
  .action(
    run(async (id: string, opts) => {
      await api().post(`${at(opts, id)}/cancel`, {})
      console.log(`✓ Canceled ${id}`)
    }),
  )
