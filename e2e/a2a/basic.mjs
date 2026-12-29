import { HOST, agent, open, add, pair, until, scenario, equal, sleep } from './lib.mjs'
const post = (url, key, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'a2a-version': '1.0', ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers }, body: JSON.stringify(body) })
await Promise.all([
  scenario('The card can be read from the internet, and a call without a key says nothing', async () => {
    const b = await agent('s2', 'door'); const door = await open(b)
    const card = await (await fetch(door.card)).json()
    equal([card.name !== undefined, card.supportedInterfaces.every((i) => i.url.startsWith(HOST))], [true, true])
    const msg = { jsonrpc: '2.0', id: 1, method: 'ListTasks', params: {} }
    const answers = await Promise.all([[door.url, null], [door.url, 'pgn_a2a_wrong'], [door.url.replace(/.$/, (c) => (c === '0' ? '1' : '0')), null]].map(async ([u, k]) => { const r = await post(u, k, msg); return [r.status, (await r.text()).replace(/"timestamp":"[^"]*"/g, '')] }))
    equal(answers.map((x) => x[0]), [401, 401, 401]); equal(answers[0][1], answers[2][1], 'an agent that is there and one that is not')
    return new URL(door.card).host
  }),
  scenario('A question, an answer, and a result with data', async () => {
    const { a, b, give, see, got } = await pair()
    const start = Date.now(), task = await give('Was invoice 4821 paid? ✓ 日本語')
    const there = await until(async () => (await got())[0]); const arrived = Date.now() - start
    equal([there.trust, there.summary], ['external', 'Was invoice 4821 paid? ✓ 日本語'])
    const say = (body) => b.call('POST', `/tasks/${there.id}/messages`, body)
    await say({ state: 'input_required', text: 'Which customer?' })
    const asked = await until(async () => { const t = await see(task.id); return t.state === 'input_required' && t }); if (!asked) throw new Error('the question never arrived')
    await a.call('POST', `/tasks/${task.id}/messages`, { text: 'Acme' })
    await until(async () => (await b.call('GET', `/tasks/${there.id}`)).data.messages.some((m) => m.text === 'Acme'))
    await say({ state: 'completed', text: 'Paid', data: { paid: true, amount: 12.5 } }); const answered = Date.now()
    const done = await until(async () => { const t = await see(task.id); return t.state === 'completed' && t }, 70); if (!done) throw new Error(`the result never arrived: ${(await see(task.id)).state}`)
    equal([done.messages.at(-1).text, done.messages.at(-1).data], ['Paid', { paid: true, amount: 12.5 }])
    return `arrived after ${(arrived / 1000).toFixed(1)}s, result back after ${((Date.now() - answered) / 1000).toFixed(1)}s`
  }),
  scenario('Cancel reaches the other side, and a refusal comes back', async () => {
    const { a, b, give, see, got } = await pair()
    const one = await give('Cancel me'); await until(async () => (await got())[0]); await a.call('POST', `/tasks/${one.id}/cancel`, {})
    if (!(await until(async () => (await got())[0].state === 'canceled'))) throw new Error('not canceled there')
    const two = await give('Refuse me'); const there = await until(async () => (await got()).find((t) => t.summary === 'Refuse me'))
    await b.call('POST', `/tasks/${there.id}/messages`, { state: 'rejected', text: 'Not ours' })
    equal((await until(async () => { const t = await see(two.id); return t.state === 'rejected' && t }, 60))?.messages.at(-1).text, 'Not ours')
  }),
  scenario('Fifty tasks at once arrive, each exactly once', async () => {
    const { give, got } = await pair()
    const sent = await Promise.all(Array.from({ length: 50 }, (_, i) => give(`Job ${i}`))); equal(sent.filter((t) => t.id).length, 50, JSON.stringify(sent.find((t) => !t.id)))
    const start = Date.now(); await until(async () => (await got()).length >= 50, 60); await sleep(3000)
    const names = (await got()).map((t) => t.summary); equal([names.length, new Set(names).size], [50, 50])
    return `${((Date.now() - start) / 1000 - 3).toFixed(1)}s`
  }),
  scenario('A very long text comes through whole, and one over the limit is refused at once', async () => {
    const { a, give, got, b } = await pair(); const long = 'Zeile mit Umlaut äöü. '.repeat(9000)
    const t = await give(long); if (!t.id) throw new Error(JSON.stringify(t)); const there = await until(async () => (await got())[0]); if (!there) throw new Error('never arrived')
    equal((await b.call('GET', `/tasks/${there.id}`)).data.messages[0].text === long.trim() || (await b.call('GET', `/tasks/${there.id}`)).data.messages[0].text === long, true)
    equal((await a.call('POST', '/tasks', { to: 'seller', text: 'x'.repeat(300_000) })).status, 400)
  }),
  scenario('Addresses that lead inside are refused', async () => {
    const a = await agent('s1', 'curious'); const seen = {}
    for (const card of ['https://127.0.0.1/card', 'https://localhost/card', 'https://127.0.0.1.sslip.io/card', 'https://169.254.169.254/latest', 'https://10.0.0.1.sslip.io/card', 'http://example.com/card', `${HOST}/inside`, 'https://[::1]/card', 'https://0x7f000001/card'])
      { const r = await add(a, `x${Object.keys(seen).length}x`, card); seen[card] = r.status }
    equal(Object.values(seen).every((s) => s === 422), true, JSON.stringify(seen)); return `${Object.keys(seen).length} tried`
  }),
  scenario('A password does not leave with a task', async () => {
    const { a, got } = await pair(); const r = await a.call('POST', '/tasks', { to: 'seller', text: 'password: Tr0ub4dor-horse' })
    equal([r.status, r.data.error?.code], [403, 'secret_found']); await sleep(2000); equal((await got()).length, 0)
  }),
])
