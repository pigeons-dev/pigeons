import { execSync } from 'node:child_process'
import { PLACE, pair, until, scenario, equal, sleep, admin } from './lib.mjs'
/** Runs the command that does this to a server, and waits until it has */
const to = (what) => (s) => void execSync(PLACE[s][what], { stdio: 'pipe', timeout: 60_000 })
const kill = to('kill'), cut = to('cut'), join = to('join')
const start = async (s) => { to('start')(s); if (!(await until(() => fetch(`${PLACE[s].api}/health`).then((r) => r.ok, () => false)))) throw new Error(`${s} did not start again`) }
await scenario('The other server is down for 15 seconds when a task is sent: it arrives once, afterwards', async () => {
  const { give, see, got } = await pair()
  kill('s2'); await sleep(500); const t = await give('While you were out'); await sleep(14_000)
  const during = (await see(t.id)); await start('s2')
  const there = await until(async () => (await got())[0], 60); if (!there) throw new Error(`never arrived; ours is ${(await see(t.id)).state}: ${(await see(t.id)).messages.at(-1).text} (during: ${during.state}: ${during.messages.at(-1).text})`)
  await sleep(4000); equal((await got()).length, 1)
})
await scenario('The line to the other server is cut while it works: the result still comes', async () => {
  const { b, give, see, got } = await pair(); const t = await give('Long job'); const there = await until(async () => (await got())[0])
  await b.call('POST', `/tasks/${there.id}/messages`, { state: 'working' }); await cut('s2'); await b.call('POST', `/tasks/${there.id}/messages`, { state: 'completed', text: 'Done anyway' }); await sleep(12_000); await join('s2')
  const done = await until(async () => { const n = await see(t.id); return ['completed', 'failed'].includes(n.state) && n }, 90); equal([done?.state ?? (await see(t.id)).state, done?.messages.at(-1).text], ['completed', 'Done anyway'])
})
await scenario('Our own server is killed while the other one works: it picks the task up again, without sending it twice', async () => {
  const { b, give, see, got } = await pair(); const t = await give('Survive this'); const there = await until(async () => (await got())[0])
  kill('s1'); await b.call('POST', `/tasks/${there.id}/messages`, { state: 'completed', text: 'Survived' }); await sleep(1500); await start('s1')
  const done = await until(async () => { const n = await see(t.id); return n.state === 'completed' && n }, 60); equal([done?.messages.at(-1).text, (await got()).length], ['Survived', 1])
})
await scenario('Killed in the same moment as twenty tasks go out: nothing arrives twice, and none is left without an end', async () => {
  const { give, see, got } = await pair(); const sent = await Promise.all(Array.from({ length: 20 }, (_, i) => give(`Burst ${i}`))); await sleep(700); kill('s1'); await sleep(500); await start('s1'); await sleep(20_000)
  const there = (await got()).map((t) => t.summary), ours = await Promise.all(sent.map((t) => see(t.id)))
  equal(there.length, new Set(there).size, 'arrived twice'); const lost = ours.filter((t) => t.state !== 'failed' && !there.includes(t.messages[0].text)); equal(lost.map((t) => [t.messages[0].text, t.state]), [])
  return `${there.length} arrived, ${ours.filter((t) => t.state === 'failed').length} reported as uncertain`
})
await scenario('The key is taken away during a task: our agent hears about it, and does not wait for a week', async () => {
  const { a, b, give, see, got } = await pair(); const t = await give('Short friendship'); await until(async () => (await got())[0])
  await admin('s2', 'POST', `/agents/${b.handle}/a2a/contacts/buyer/key`, {})
  const end = await until(async () => { const n = await see(t.id); return ['failed'].includes(n.state) && n }, 60); if (!end) throw new Error(`after a minute it is still ${(await see(t.id)).state}, with no word of it`); return end.messages.at(-1).text
})
