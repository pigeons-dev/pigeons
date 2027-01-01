import { readFileSync } from 'node:fs'
/** Where run.mjs put this run: the two servers, their keys and their logs */
export const DIR = process.env.LIVE_DIR
export const HERE = new URL('./', import.meta.url).pathname
/** The servers of this run, as run.mjs or the person who started it describes them. See README.md */
export const PLACE = JSON.parse(readFileSync(`${DIR}/place.json`, 'utf8'))
/** Where the Python agents are */
export const HOST = PLACE.agents
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export async function api(s, key, method, path, body) {
  const res = await fetch(`${PLACE[s].api}/v1${path}`, { method, headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const data = await res.json().catch(() => null)
  return { status: res.status, data }
}
/** As an operator, who waits when told that it is too fast, and hears of anything that did not work */
export async function admin(s, ...rest) {
  for (let i = 0; ; i++) { const r = await api(s, PLACE[s].key, ...rest); if (r.status !== 429 || i > 40) return r; await sleep(300 + Math.random() * 700) }
}
let n = 0
export async function agent(s, name, more = {}) {
  const handle = `${name}-${process.pid}-${++n}`
  const made = await admin(s, 'POST', '/agents', { handle, email: null, description: `Test agent ${name}`, limits: { tasksPerAgentPerHour: 500, tasksPerHour: 500 }, ...more })
  if (made.status !== 201) throw new Error(JSON.stringify(made.data))
  const { data: key } = await admin(s, 'POST', '/api-keys', { name: handle, agent: handle }); if (!key?.key) throw new Error(`no key: ${JSON.stringify(key)}`)
  return { s, id: made.data.id, handle, key: key.key, call: (method, path, body) => api(s, key.key, method, `/agents/me${path}`, body) }
}
/** Turns the agent on for others and invites one: the address of its card, and a key */
export async function open(a, who = 'guest') {
  const on = await admin(a.s, 'PATCH', `/agents/${a.handle}/a2a`, { enabled: true })
  const { data } = await admin(a.s, 'POST', `/agents/${a.handle}/a2a/contacts`, { name: who, invite: true })
  return { card: on.data.cardUrl, url: on.data.url, key: data.key }
}
export const add = (a, name, cardUrl, key) => admin(a.s, 'POST', `/agents/${a.handle}/a2a/contacts`, { name, cardUrl, ...(key ? { key } : {}) })
export async function pair() {
  const [a, b] = [await agent('s1', 'buyer'), await agent('s2', 'seller')]
  const door = await open(b, 'buyer')
  const added = await add(a, 'seller', door.card, door.key)
  if (added.status !== 201) throw new Error(`could not add: ${JSON.stringify(added.data)}`)
  return { a, b, door, give: async (text, more = {}) => { const r = await a.call('POST', '/tasks', { to: 'seller', text, ...more }); if (r.status !== 201) throw new Error(`task refused: ${JSON.stringify(r.data)}`); return r.data }, see: async (id) => (await a.call('GET', `/tasks/${id}`)).data, got: async () => (await b.call('GET', '/tasks?role=received&limit=100')).data.data }
}
export async function until(what, seconds = 45) {
  const start = Date.now()
  for (;;) { const v = await what(); if (v) return v; if (Date.now() - start > seconds * 1000) return null; await sleep(500) }
}
export async function scenario(name, fn) {
  const start = Date.now()
  try { const note = await fn(); console.log(`PASS  ${name}${note ? `  (${note})` : ''}  ${((Date.now() - start) / 1000).toFixed(1)}s`) }
  catch (err) { process.exitCode = 1; console.log(`FAIL  ${name}\n      ${String(err.message).slice(0, 700)}  ${((Date.now() - start) / 1000).toFixed(1)}s`) }
}
/** The names in an object have no order in JSON, and other software returns them in one of its own */
const sorted = (value) => (Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((name) => [name, sorted(value[name])])) : value)
export const equal = (got, want, what = '') => { if (JSON.stringify(sorted(got)) !== JSON.stringify(sorted(want))) throw new Error(`${what} got ${JSON.stringify(got)?.slice(0, 500)}, wanted ${JSON.stringify(want)?.slice(0, 300)}`) }
