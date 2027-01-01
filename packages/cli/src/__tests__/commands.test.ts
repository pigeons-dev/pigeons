import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Command } from 'commander'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { program } from '../program.js'

// The CLI as it is used: a program started with arguments, against a server. The server here is a stand-in that
// writes down what it is asked. A command that asks for the wrong thing, or for nothing, fails its line below.

const entry = fileURLToPath(new URL('../index.ts', import.meta.url))
const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href
// When the run is measured (NODE_V8_COVERAGE), the started program is measured too
const measured: Record<string, string> = process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}

// Made here, so that no line of this file looks like a real key
const KEY = `pgn_${'c3'.repeat(20)}`
const OTHER_KEY = `pgn_${'d4'.repeat(20)}`
const PLATFORM_KEY = `pgn_plat_${'e5'.repeat(20)}`
/** What a stranger could have put into a subject: it would rename the terminal window */
const ESCAPE = '\u001b]0;taken over\u0007'

/** An answer with something in every place a command looks, so that each can print what it got. */
const thing = {
  id: 'x_1', handle: 'atlas', name: `Atlas ${ESCAPE}`, description: null, labels: [], status: 'active', state: 'working', email: { address: 'atlas@example.com', inboxId: 'inb_1' },
  policy: { inbound: 'allow', outbound: 'approve_new', screening: 'label' }, from: 'who@other.example', to: ['a@example.com'], subject: `Hello ${ESCAPE}`, text: 'T', warnings: [],
  direction: 'inbound', key: 'pgn_shown_once', secret: 'shown-once', url: 'https://x.example/h', events: ['email.sent'], stats: {}, steps: [], records: [], messages: [], recipients: ['a@example.com'],
  message: { to: ['a@example.com'], subject: 'S', text: 'T' }, why: 'new_recipient', address: 'a@example.com', reason: 'manual', domain: 'example.com', verificationStatus: 'pending',
  sendingStatus: 'active', dailyRecipientLimit: null, pausedReason: null, pausedAt: null, today: { recipients: 0, outsideRecipients: 0 }, enabled: true, contacts: [], scopes: null,
  lastDays: { days: 7, recipients: 0, outsideRecipients: 0, bounces: 0, complaints: 0, bounceRate: 0, complaintRate: 0 }, thresholds: { minimumRecipients: 100, bounceRate: { warn: 0.025, pause: 0.05 }, complaintRate: { warn: 0.0005, pause: 0.001 } },
  erased: true, suppressed: true, emails: 0, approvals: 0, rules: 0, rawMessagesLeftInStorage: 0, deleted: true, createdAt: '2027-01-05T09:30:00.000Z', prefix: 'pgn_c3c3', kind: 'admin', organizationId: 'org_1',
}
const answer = { ...thing, data: [thing], has_more: false, next_cursor: null }

const asked: string[] = []
let status = 200
let api: Server
let url: string
let home: string

beforeAll(async () => {
  api = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      asked.push(`${req.headers['x-api-key'] === KEY ? '' : `[${String(req.headers['x-api-key']).slice(0, 8)}] `}${req.method} ${req.url}${raw ? ` ${raw}` : ''}`)
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(status < 300 ? answer : { error: { type: 'x', code: 'refused', message: 'The server said no' } }))
    })
  })
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(api.address() as { port: number }).port}`
})
afterAll(() => api.close())
beforeEach(() => {
  asked.length = 0
  status = 200
  home = mkdtempSync(join(tmpdir(), 'pigeons-cli-'))
})

/** Runs `pigeons` with these words, in a folder and a home of its own. */
function pigeons(words: string[], env: Record<string, string> = { PIGEONS_URL: url, PIGEONS_API_KEY: KEY }): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', loader, entry, ...words], { cwd: home, env: { PATH: process.env.PATH ?? '', ...measured, HOME: home, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (chunk) => (out += chunk))
    child.stderr.on('data', (chunk) => (out += chunk))
    child.on('exit', (code) => resolve({ code, out }))
  })
}

// What each command asks the server. Written down from the commands as they are, and read line by line: an id is
// always one part of the path, however it is spelled, and nothing is asked that the words do not say.
const COMMANDS: Array<[string, string[]]> = [
  ['whoami', ['GET /v1/api-keys/self', 'GET /v1/organization']],
  ['status', ['[undefine] GET /health']],
  ['send --to a@example.com --subject S --text T', ['POST /v1/emails {"to":"a@example.com","subject":"S","text":"T"}']],
  ['emails list --limit 5', ['GET /v1/emails?limit=5']],
  ['emails get msg_1', ['GET /v1/emails/msg_1']],
  ['domains add example.com', ['POST /v1/domains {"domain":"example.com"}']],
  ['domains list', ['GET /v1/domains']],
  ['domains verify dom_1', ['GET /v1/domains/dom_1/verify']],
  ['templates list', ['GET /v1/templates']],
  ['templates get welcome', ['GET /v1/templates/welcome']],
  ['templates delete welcome', ['DELETE /v1/templates/welcome']],
  ['contacts list', ['GET /v1/contacts?limit=25']],
  ['contacts get a+b@example.com', ['GET /v1/contacts/a%2Bb%40example.com']],
  ['contacts create --email a@example.com', ['POST /v1/contacts {"email":"a@example.com"}']],
  ['contacts delete a@example.com', ['DELETE /v1/contacts/a%40example.com']],
  ['contacts unsubscribe a@example.com', ['POST /v1/contacts/a%40example.com/unsubscribe {}']],
  ['suppressions list', ['GET /v1/suppressions?limit=25']],
  ['suppressions add a@example.com --note asked', ['POST /v1/suppressions {"address":"a@example.com","note":"asked"}']],
  ['suppressions remove a@example.com', ['DELETE /v1/suppressions/a%40example.com']],
  ['sending', ['GET /v1/organization/sending']],
  ['sending pause', ['POST /v1/organization/sending/pause {}']],
  ['sending resume', ['POST /v1/organization/sending/resume {}']],
  ['agent create atlas --email atlas@example.com', ['POST /v1/agents {"handle":"atlas","email":"atlas@example.com"}']],
  ['agent list --label support', ['GET /v1/agents?limit=25&label=support']],
  ['agent get atlas', ['GET /v1/agents/atlas']],
  ['agent update atlas --status paused --screening hold', ['PATCH /v1/agents/atlas {"status":"paused","policy":{"screening":"hold"}}']],
  ['agent delete atlas', ['DELETE /v1/agents/atlas']],
  ['agent messages atlas --direction inbound', ['GET /v1/agents/atlas/messages?limit=25&direction=inbound']],
  ['agent held atlas', ['GET /v1/agents/atlas/messages?held=true&limit=25']],
  ['agent release atlas imsg_1', ['POST /v1/agents/atlas/messages/imsg_1/release {}']],
  ['agent drop atlas imsg_1', ['POST /v1/agents/atlas/messages/imsg_1/drop {}']],
  ['agent delete-message atlas imsg_1', ['DELETE /v1/agents/atlas/messages/imsg_1']],
  ['agent delete-thread atlas thr_1', ['DELETE /v1/agents/atlas/threads/thr_1']],
  ['agent send atlas --to a@example.com --subject S --text T', ['POST /v1/agents/atlas/messages {"to":["a@example.com"],"subject":"S","text":"T"}']],
  ['agent rules list atlas', ['GET /v1/agents/atlas/rules']],
  ['agent rules add atlas --allow partner.example', ['POST /v1/agents/atlas/rules {"action":"allow","match":"partner.example","direction":"both"}']],
  ['agent rules add all --block spam.example --direction inbound', ['POST /v1/rules {"action":"block","match":"spam.example","direction":"inbound"}']],
  ['agent rules remove atlas rul_1', ['DELETE /v1/agents/atlas/rules/rul_1']],
  ['agent get ../api-keys', ['GET /v1/agents/..%2Fapi-keys']],
  ['agent message atlas imsg_1', ['GET /v1/agents/atlas/messages/imsg_1']],
  ['agent search atlas net 30 invoic* --from partner.example --after 2027-01-01', ['GET /v1/agents/atlas/messages?q=net+30+invoic*&limit=25&from=partner.example&after=2027-01-01']],
  ['agent forward atlas imsg_1 --to boss@example.com,cfo@example.com --text See-below --no-attachments', ['POST /v1/agents/atlas/messages/imsg_1/forward {"to":["boss@example.com","cfo@example.com"],"text":"See-below","includeAttachments":false}']],
  ['agent forward atlas ../x --to boss@example.com', ['POST /v1/agents/atlas/messages/..%2Fx/forward {"to":["boss@example.com"]}']],
  ['agent send atlas --to a@example.com --subject S --text T --at 2099-01-05T09:30:00+01:00', ['POST /v1/agents/atlas/messages {"to":["a@example.com"],"subject":"S","text":"T","scheduledAt":"2099-01-05T08:30:00.000Z"}']],
  ['agent send atlas --to a@example.com --subject S --text T --at tomorrow-ish', []],
  ['agent scheduled atlas --status scheduled', ['GET /v1/agents/atlas/scheduled?limit=25&status=scheduled']],
  ['agent cancel-scheduled atlas sch_1', ['DELETE /v1/agents/atlas/scheduled/sch_1']],
  ['agent messages me', ['GET /v1/agents/me/messages?limit=25']],
  ['approvals list', ['GET /v1/approvals?limit=25&status=pending']],
  ['approvals show apr_1', ['GET /v1/approvals/apr_1']],
  ['approvals approve apr_1', ['POST /v1/approvals/apr_1/approve {}']],
  ['approvals reject apr_1 --reason no', ['POST /v1/approvals/apr_1/reject {"reason":"no"}']],
  ['task agents', ['GET /v1/agents/me/directory']],
  ['task send billing Do-it', ['POST /v1/agents/me/tasks {"to":"billing","text":"Do-it"}']],
  ['task list', ['GET /v1/agents/me/tasks?limit=25']],
  ['task show tsk_1', ['GET /v1/agents/me/tasks/tsk_1']],
  ['task reply tsk_1 Done', ['POST /v1/agents/me/tasks/tsk_1/messages {"text":"Done"}']],
  ['task cancel tsk_1', ['POST /v1/agents/me/tasks/tsk_1/cancel {}']],
  ['slack status atlas', ['GET /v1/agents/atlas/slack']],
  ['slack send atlas #team hi', ['POST /v1/agents/atlas/slack/messages {"to":"#team","text":"hi"}']],
  ['slack messages atlas', ['GET /v1/agents/atlas/slack/messages?limit=25']],
  ['slack disconnect atlas', ['DELETE /v1/agents/atlas/slack']],
  ['a2a status atlas', ['GET /v1/agents/atlas/a2a']],
  ['a2a enable atlas', ['PATCH /v1/agents/atlas/a2a {"enabled":true}']],
  ['a2a disable atlas', ['PATCH /v1/agents/atlas/a2a {"enabled":false}']],
  ['a2a invite atlas partner', ['POST /v1/agents/atlas/a2a/contacts {"name":"partner","invite":true}', 'GET /v1/agents/atlas/a2a']],
  ['a2a remove atlas partner', ['DELETE /v1/agents/atlas/a2a/contacts/partner']],
  ['inboxes list', ['GET /v1/inboxes?limit=25']],
  ['inboxes get inb_1', ['GET /v1/inboxes/inb_1']],
  ['inboxes pause inb_1', ['POST /v1/inboxes/inb_1/pause {}']],
  ['inboxes resume inb_1', ['POST /v1/inboxes/inb_1/resume {}']],
  ['inboxes messages-list inb_1', ['GET /v1/inboxes/inb_1/messages?limit=25']],
  ['inboxes messages-get inb_1 imsg_1', ['GET /v1/inboxes/inb_1/messages/imsg_1']],
  ['inboxes threads-list inb_1', ['GET /v1/inboxes/inb_1/threads?limit=25']],
  ['inboxes threads-get inb_1 thr_1', ['GET /v1/inboxes/inb_1/threads/thr_1']],
  ['webhooks create --endpoint https://x.example/h --events email.sent,email.bounced', ['POST /v1/webhooks {"url":"https://x.example/h","events":["email.sent","email.bounced"]}']],
  ['webhooks list', ['GET /v1/webhooks?limit=25']],
  ['webhooks get whk_1', ['GET /v1/webhooks/whk_1']],
  ['webhooks delete whk_1', ['DELETE /v1/webhooks/whk_1']],
  ['webhooks rotate-secret whk_1', ['POST /v1/webhooks/whk_1/rotate-secret {}']],
  ['webhooks deliveries whk_1', ['GET /v1/webhooks/whk_1/deliveries?limit=25']],
  ['webhooks replay whk_1 whd_1', ['POST /v1/webhooks/whk_1/deliveries/whd_1/replay {}']],
  ['campaigns list', ['GET /v1/campaigns?limit=25']],
  ['campaigns get cmp_1', ['GET /v1/campaigns/cmp_1']],
  ['campaigns send cmp_1', ['POST /v1/campaigns/cmp_1/send {}']],
  ['campaigns cancel cmp_1', ['POST /v1/campaigns/cmp_1/cancel {}']],
  ['campaigns stats cmp_1', ['GET /v1/campaigns/cmp_1']],
  ['sequences list', ['GET /v1/sequences?limit=25']],
  ['sequences get seq_1', ['GET /v1/sequences/seq_1']],
  ['sequences activate seq_1', ['POST /v1/sequences/seq_1/activate {}']],
  ['sequences pause seq_1', ['POST /v1/sequences/seq_1/pause {}']],
  ['sequences enroll seq_1 ctc_1', ['POST /v1/sequences/seq_1/enroll {"contactId":"ctc_1"}']],
  ['sequences enrollments seq_1', ['GET /v1/sequences/seq_1/enrollments?limit=25']],
  ['topics list', ['GET /v1/topics?limit=25']],
  ['topics create --name News', ['POST /v1/topics {"name":"News"}']],
  ['topics delete top_1', ['DELETE /v1/topics/top_1']],
  ['settings', ['GET /v1/organization']],
  ['settings set --approver-email you@example.com --keep-messages 90', ['PATCH /v1/organization {"approverEmail":"you@example.com","messageRetentionDays":90}']],
  ['settings set --ai-notice none --keep-messages forever', ['PATCH /v1/organization {"aiNotice":null,"messageRetentionDays":null}']],
  ['audit --agent atlas', ['GET /v1/audit?limit=25&agent=atlas']],
  ['key create --name watch --agent atlas --read-only', ['POST /v1/api-keys {"name":"watch","agent":"atlas","readOnly":true}']],
  ['key list', ['GET /v1/api-keys']],
  ['key revoke key_1', ['DELETE /v1/api-keys/key_1']],
  ['data erase a@example.com', []],
  ['data erase a@example.com --yes --keep-contactable', ['POST /v1/organization/erase {"address":"a@example.com","keepContactable":true}']],
  ['org create Acme --daily-limit 5', ['[pgn_plat] POST /v1/organizations {"name":"Acme","dailyRecipientLimit":5}']],
  ['org list', ['[pgn_plat] GET /v1/organizations?limit=25']],
  ['org get org_1', ['[pgn_plat] GET /v1/organizations/org_1']],
  ['org suspend org_1', ['[pgn_plat] PATCH /v1/organizations/org_1 {"status":"suspended"}']],
  ['org resume org_1', ['[pgn_plat] PATCH /v1/organizations/org_1 {"status":"active"}']],
  ['org sending org_1', ['[pgn_plat] GET /v1/organizations/org_1/sending']],
  ['org pause-sending org_1', ['[pgn_plat] POST /v1/organizations/org_1/sending/pause {}']],
  ['org resume-sending org_1', ['[pgn_plat] POST /v1/organizations/org_1/sending/resume {}']],
  ['org limit org_1 none', ['[pgn_plat] PATCH /v1/organizations/org_1 {"dailyRecipientLimit":null}']],
  ['org delete org_1 --confirm org_1', ['[pgn_plat] DELETE /v1/organizations/org_1?confirm=org_1']],
  ['org create-key org_1 --name k', ['[pgn_plat] POST /v1/organizations/org_1/api-keys {"name":"k"}']],
  // The rest of the commands, so that every one of them is run at least once
  ['templates preview welcome --data {"name":"Ana"}', ['POST /v1/templates/welcome/preview {"data":{"name":"Ana"}}']],
  ['approvals wait apr_1 --timeout 0', ['GET /v1/approvals/apr_1?wait=0']],
  ['task wait tsk_1 --timeout 0', ['GET /v1/agents/me/tasks/tsk_1?wait=0']],
  ['slack notify atlas --channel #team --approver ana,bo --on approvals', ['PATCH /v1/agents/atlas/slack {"channel":"#team","approvers":["ana","bo"],"on":["approvals"]}']],
  ['slack notify atlas --channel none', ['PATCH /v1/agents/atlas/slack {"channel":null}']],
  ['slack notify atlas', []],
  ['a2a new-key atlas partner', ['POST /v1/agents/atlas/a2a/contacts/partner/key {}', 'GET /v1/agents/atlas/a2a']],
  ['inboxes create --name Support --email s@example.com --webhook-url https://x.example/h', ['POST /v1/inboxes {"name":"Support","emailAddress":"s@example.com","webhookUrl":"https://x.example/h"}']],
  ['inboxes messages-send inb_1 --to a@example.com --subject S --text T --in-reply-to imsg_1', ['POST /v1/inboxes/inb_1/messages {"to":"a@example.com","subject":"S","text":"T","inReplyTo":"imsg_1"}']],
  ['campaigns create --name News --subject S --template tpl_1 --filter {"tags":{"contains":"vip"}}', ['POST /v1/campaigns {"name":"News","subject":"S","templateId":"tpl_1","audienceFilter":{"tags":{"contains":"vip"}}}']],
  ['campaigns create --name News --filter {broken', []],
  ['sequences create --name Welcome --trigger {"event":"contact.created"}', ['POST /v1/sequences {"name":"Welcome","trigger":{"event":"contact.created"}}']],
  ['topics get top_1', ['GET /v1/topics/top_1']],
  ['settings show', ['GET /v1/organization']],
]

/** Commands that a line above cannot run, with the test that does. */
const ELSEWHERE: Record<string, string> = {
  login: 'below', 'data export': 'below', 'agent attachment': 'below',
  'templates push': 'files-and-waiting', 'templates pull': 'files-and-waiting', 'contacts import': 'files-and-waiting',
  'slack connect': 'files-and-waiting', 'slack install': 'files-and-waiting', 'a2a add': 'files-and-waiting',
  listen: 'listen', 'setup aws': 'setup-aws',
}

/** Every command there is, read from the program itself. */
const names = (command: Command, path: string[] = []): string[] => command.commands.length === 0 ? [path.join(' ')] : command.commands.flatMap((one) => names(one, [...path, one.name()]))

describe('every command', () => {
  it('has a line above or a test of its own, so that a new one cannot go untested', () => {
    const all = names(program)
    expect(all.length).toBeGreaterThan(100)
    const run = (name: string) => COMMANDS.some(([line]) => line === name || line.startsWith(`${name} `))
    // `approvals` is also known as `approval`, and `task` as `tasks`: the lines use the names in the help
    expect(all.filter((name) => !run(name) && !(name in ELSEWHERE))).toEqual([])
    expect(Object.keys(ELSEWHERE).filter((name) => !all.includes(name))).toEqual([])
  })

  it.each(COMMANDS)('pigeons %s', async (line, requests) => {
    const { out } = await pigeons(line.split(' '), { PIGEONS_URL: url, PIGEONS_API_KEY: KEY, ...(line.startsWith('org ') ? { PIGEONS_PLATFORM_KEY: PLATFORM_KEY } : {}) })
    expect(asked).toEqual(requests)
    expect(out).not.toContain(KEY)
    // Whatever the server sent back, nothing in it reaches the terminal as a command to it
    expect(out).not.toContain('\u001b]')
  })
})

describe('where the server is and which key to use', () => {
  it('come from the command line first, then from the environment, then from what login saved', async () => {
    // Saved by login, readable by nobody else
    expect((await pigeons(['login', '--url', url, '--api-key', OTHER_KEY], {})).code).toBe(0)
    const saved = join(home, '.config', 'pigeons', 'config.json')
    expect(statSync(saved).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(saved, 'utf8'))).toMatchObject({ apiKey: OTHER_KEY })
    asked.length = 0
    const run = async (words: string[], env: Record<string, string>) => {
      const child = new Promise<string>((resolve) => {
        const started = spawn(process.execPath, ['--import', loader, entry, ...words], { cwd: home, env: { PATH: process.env.PATH ?? '', ...measured, HOME: home, ...env }, stdio: 'ignore' })
        started.on('exit', () => resolve(asked.splice(0).join(';')))
      })
      return child
    }
    expect(await run(['emails', 'list'], {})).toBe('[pgn_d4d4] GET /v1/emails?limit=25')
    expect(await run(['emails', 'list'], { PIGEONS_API_KEY: KEY })).toBe('GET /v1/emails?limit=25')
    expect(await run(['emails', 'list', '--api-key', OTHER_KEY], { PIGEONS_API_KEY: KEY })).toBe('[pgn_d4d4] GET /v1/emails?limit=25')
    expect(await run(['--api-key', OTHER_KEY, 'emails', 'list'], { PIGEONS_API_KEY: KEY, PIGEONS_URL: 'http://127.0.0.1:1' })).toBe('')
    expect(await run(['--url', url, 'emails', 'list'], { PIGEONS_API_KEY: KEY, PIGEONS_URL: 'http://127.0.0.1:1' })).toBe('GET /v1/emails?limit=25')
  }, 30_000)

  it('are asked for when they are missing, and nothing is sent anywhere', async () => {
    const { code, out } = await pigeons(['emails', 'list'], {})
    expect(code).toBe(1)
    expect(out).toContain('pigeons login')
    expect(asked).toEqual([])
  })
})

describe('when something goes wrong', () => {
  it('says what the server said in one line and ends with an error, for a script to notice', async () => {
    status = 403
    for (const words of [['agent', 'get', 'atlas'], ['contacts', 'create', '--email', 'a@example.com'], ['data', 'erase', 'a@example.com', '--yes'], ['webhooks', 'rotate-secret', 'whk_1']]) {
      const { code, out } = await pigeons(words)
      expect([words.join(' '), code, out.trim()]).toEqual([words.join(' '), 1, 'Failed: The server said no'])
    }
  }, 30_000)

  it('does not delete a person, or write over a file, without being told to', async () => {
    const unsure = await pigeons(['data', 'erase', 'a@example.com'])
    expect(unsure.code).toBe(1)
    expect(unsure.out).toContain('--yes')
    expect(asked).toEqual([])

    expect((await pigeons(['data', 'export', '--out', 'export.json'])).code).toBe(0)
    const file = join(home, 'export.json')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ id: 'x_1' })
    writeFileSync(file, 'mine')
    const again = await pigeons(['data', 'export', '--out', 'export.json'])
    expect(again.code).toBe(1)
    expect(readFileSync(file, 'utf8')).toBe('mine')
  }, 30_000)
})

describe('files', () => {
  it('go along with a message when they are named, as they are on disk', async () => {
    writeFileSync(join(home, 'report.pdf'), Buffer.from([37, 80, 68, 70, 0, 255]))
    writeFileSync(join(home, 'notes.txt'), 'Hi')
    expect((await pigeons(['agent', 'send', 'atlas', '--to', 'a@example.com', '--subject', 'S', '--text', 'T', '--attach', 'report.pdf', '--attach', join(home, 'notes.txt')])).code).toBe(0)
    expect((await pigeons(['send', '--to', 'a@example.com', '--subject', 'S', '--text', 'T', '--attach', 'notes.txt'])).out).toContain('with 1 file(s)')
    expect(asked).toEqual([
      'POST /v1/agents/atlas/messages {"to":["a@example.com"],"subject":"S","text":"T","attachments":[{"filename":"report.pdf","content":"JVBERgD/"},{"filename":"notes.txt","content":"SGk="}]}',
      'POST /v1/emails {"to":"a@example.com","subject":"S","text":"T","attachments":[{"filename":"notes.txt","content":"SGk="}]}',
    ])
  }, 30_000)

  it('are not sent when one cannot be read, or when they are too large together', async () => {
    writeFileSync(join(home, 'large.bin'), Buffer.alloc(11 * 1024 * 1024))
    for (const [file, why] of [['missing.pdf', 'Cannot read missing.pdf'], ['.', 'Cannot read .'], ['large.bin', '10 MB together']]) {
      const { code, out } = await pigeons(['agent', 'send', 'atlas', '--to', 'a@example.com', '--subject', 'S', '--text', 'T', '--attach', file])
      expect([file, code, out.includes(why)]).toEqual([file, 1, true])
    }
    expect(asked).toEqual([])
  }, 30_000)
})

describe('a file that someone sent', () => {
  /** Answers the next request with a file of this name, as the server does */
  const serve = (name: string, content: Buffer) => {
    api.removeAllListeners('request')
    api.on('request', (req, res) => {
      asked.push(`${req.method} ${req.url}`)
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="x"; filename*=UTF-8''${encodeURIComponent(name)}`, 'x-attachment-content-type': 'application/pdf' }).end(content)
    })
  }

  it('is saved in this folder for its owner only, whatever name and folder it claims, and never over another file', async () => {
    const bytes = Buffer.from([37, 80, 68, 70, 0, 255])
    for (const [claimed, saved] of [['invoice.pdf', 'invoice.pdf'], ['../../.ssh/authorized_keys', 'authorized_keys'], ['.zshrc', '_zshrc'], ['C:\\Users\\x\\run.cmd', 'run.cmd'], ['...', '_'], ['a\u0007b.txt', 'a_b.txt']]) {
      serve(claimed, bytes)
      const { code, out } = await pigeons(['agent', 'attachment', 'atlas', 'imsg_1', '0'])
      expect([claimed, code]).toEqual([claimed, 0])
      expect(out).toContain(`Wrote ${saved} (6 bytes`)
      expect(readFileSync(join(home, saved)).equals(bytes)).toBe(true)
      expect(statSync(join(home, saved)).mode & 0o777).toBe(0o600)
    }
    expect(asked[0]).toBe('GET /v1/agents/atlas/messages/imsg_1/attachments/0')

    // The same name again: the file that is there stays
    writeFileSync(join(home, 'mine.pdf'), 'mine')
    serve('mine.pdf', bytes)
    const again = await pigeons(['agent', 'attachment', 'atlas', 'imsg_1', '0'])
    expect([again.code, again.out.includes('already there'), readFileSync(join(home, 'mine.pdf'), 'utf8')]).toEqual([1, true, 'mine'])
    expect((await pigeons(['agent', 'attachment', 'atlas', 'imsg_1', '0', '--out', 'other.pdf'])).code).toBe(0)
    expect(readFileSync(join(home, 'other.pdf')).equals(bytes)).toBe(true)
  }, 60_000)
})
