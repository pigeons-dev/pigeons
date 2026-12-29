// The official JavaScript SDK as a caller: js.mjs <card url> <key> <transport> <text> [answer]
import { createRequire } from 'node:module'
const from = createRequire(new URL('../../packages/core/package.json', import.meta.url))
const { Role, TaskState } = await import(from.resolve('@a2a-js/sdk'))
const { ClientFactory, DefaultAgentCardResolver, JsonRpcTransportFactory, RestTransportFactory } = await import(from.resolve('@a2a-js/sdk/client'))
const [, , card, key, transport, text, answer] = process.argv
const client = await new ClientFactory({ transports: [new JsonRpcTransportFactory({}), new RestTransportFactory({})], preferredTransports: [transport], cardResolver: new DefaultAgentCardResolver({}) }).createFromUrl(card, '')
const options = { serviceParameters: { Authorization: `Bearer ${key}` } }
let n = 0
const send = (value, more = {}) => client.sendMessage({ tenant: '', metadata: undefined, configuration: { acceptedOutputModes: [], taskPushNotificationConfig: undefined, returnImmediately: false },
  message: { messageId: `js-${Date.now()}-${++n}`, contextId: '', taskId: '', role: Role.ROLE_USER, parts: [{ content: { $case: 'text', value }, metadata: undefined, filename: '', mediaType: 'text/plain' }], metadata: undefined, extensions: [], referenceTaskIds: [], ...more } }, options)
const words = (parts) => (parts ?? []).map((p) => p.content?.value).filter((v) => typeof v === 'string').join(' ')
const settle = async (task) => { while ([TaskState.TASK_STATE_SUBMITTED, TaskState.TASK_STATE_WORKING].includes(task.status.state)) { await new Promise((r) => setTimeout(r, 1500)); task = await client.getTask({ tenant: '', id: task.id }, options) } return task }
let task = await settle(await send(text))
if (task.status.state === TaskState.TASK_STATE_INPUT_REQUIRED) { console.log('ASKED', words(task.status.message?.parts)); task = await settle(await send(answer, { taskId: task.id, contextId: task.contextId })) }
console.log(TaskState[task.status.state], words(task.artifacts?.flatMap((a) => a.parts)) || words(task.status.message?.parts))
