import { DIR, HERE, HOST, agent, open, add, until, scenario, equal, sleep } from './lib.mjs'
import { spawn } from 'node:child_process'
const run = (cmd, args, cwd) => new Promise((resolve) => { const c = spawn(cmd, args, { cwd }); let out = ''; c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (out += d)); const t = setTimeout(() => c.kill(), 100_000); c.on('close', () => { clearTimeout(t); resolve(out.trim().split('\n').filter((l) => !/Warning|trace-/.test(l)).slice(-6)) }) })
/** One of our agents that answers by itself: asks once, then finishes */
async function responder() {
  const b = await agent('s2', 'desk'); const door = await open(b); let on = true
  ;(async () => { while (on) { for (const t of (await b.call('GET', '/tasks?role=received&state=submitted')).data?.data ?? []) {
    const full = (await b.call('GET', `/tasks/${t.id}`)).data, said = full.messages.filter((m) => m.role === 'sender')
    await b.call('POST', `/tasks/${t.id}/messages`, said.length === 1 ? { state: 'input_required', text: 'Which color?' } : { state: 'completed', text: `Painted ${said.at(-1).text}` }) } await sleep(400) } })()
  return { ...door, stop: () => (on = false) }
}
const want = ['ASKED Which color?', 'TASK_STATE_COMPLETED Painted blue']
const jobs = []
for (const binding of ['JSONRPC', 'HTTP+JSON']) {
  jobs.push(scenario(`The official JavaScript SDK calls us over ${binding}`, async () => { const d = await responder(); try { equal(await run('node', [`${HERE}/call.mjs`, d.card, d.key, binding, 'Paint it', 'blue']), want) } finally { d.stop() } }))
  jobs.push(scenario(`The official Python SDK calls us over ${binding}`, async () => { const d = await responder(); try { equal(await run(`${DIR}/py/bin/python`, [`${HERE}/call.py`, d.url, d.key, binding, 'Paint it', 'blue']), want) } finally { d.stop() } }))
  const path = binding === 'JSONRPC' ? 'pr' : 'ph'
  const ask = async (text) => { const a = await agent('s1', 'caller'); const r = await add(a, 'python', `${HOST}/${path}/.well-known/agent-card.json`, 'python-agent-key'); if (r.status !== 201) throw new Error(JSON.stringify(r.data)); const made = await a.call('POST', '/tasks', { to: 'python', text }); if (made.status !== 201) throw new Error(JSON.stringify(made.data)); const t = made.data; return { a, t, see: async () => (await a.call('GET', `/tasks/${t.id}`)).data } }
  const ends = async (x, states, s = 60) => { const t = await until(async () => { const now = await x.see(); return states.includes(now.state) && now }, s); if (!t) throw new Error(`still ${(await x.see()).state}`); return [t.state, t.messages.at(-1).text ?? t.messages.at(-1).data] }
  const all = ['completed', 'failed', 'input_required']
  jobs.push(scenario(`We call a Python agent over ${binding}: answer, data, failure`, async () => {
    const [e, d, f] = await Promise.all(['echo hello', 'data', 'fail'].map(ask))
    equal(await ends(e, all), ['completed', 'Echo: echo hello']); equal(await ends(d, all), ['completed', { total: 42, items: ['a', 'b'] }]); equal(await ends(f, all), ['failed', 'It broke'])
  }))
  jobs.push(scenario(`We call a Python agent over ${binding}: it asks back`, async () => {
    const x = await ask('ask color'); equal(await ends(x, all), ['input_required', 'Which color?'])
    await x.a.call('POST', `/tasks/${x.t.id}/messages`, { text: 'blue' }); equal(await ends(x, ['completed', 'failed']), ['completed', 'You answered: blue'])
  }))
  jobs.push(scenario(`We call a Python agent over ${binding}: it works for 20 seconds`, async () => { const x = await ask('slow 20'); equal(await ends(x, all, 80), ['completed', 'Echo: slow 20']) }))
  jobs.push(scenario(`We call a Python agent over ${binding}: it takes 20 seconds to even answer the call`, async () => { const x = await ask('block 20'); equal(await ends(x, all, 80), ['completed', 'Echo: block 20']) }))
}
await Promise.all(jobs)
