import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'

// The commands whose work is more than one request: they read files, write files, ask for a token, or wait.
// The server is a stand-in whose answer each test decides.

const entry = fileURLToPath(new URL('../index.ts', import.meta.url))
const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href
const measured: Record<string, string> = process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}
const KEY = `pgn_${'c3'.repeat(20)}`

interface Asked {
  method: string
  path: string
  body: any
}
const asked: Asked[] = []
let reply: (request: Asked) => { status?: number; body: unknown }
let api: Server
let url: string
let home: string

const refused = (status: number, message: string) => ({ status, body: { error: { type: 'x', code: 'x', message } } })

beforeAll(async () => {
  api = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const request = { method: req.method ?? '', path: req.url ?? '', body: raw ? JSON.parse(raw) : undefined }
      asked.push(request)
      const { status = 200, body } = reply(request)
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    })
  })
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(api.address() as { port: number }).port}`
})
afterAll(() => api.close())
beforeEach(() => {
  asked.length = 0
  reply = () => ({ body: {} })
  home = mkdtempSync(join(tmpdir(), 'pigeons-cli-'))
})

/** Runs `pigeons`, with these lines typed into it. What it prints as a result and what it says besides are kept apart. */
function pigeons(words: string[], { env = {}, typed = '' }: { env?: Record<string, string>; typed?: string } = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', loader, entry, ...words], {
      cwd: home, env: { PATH: process.env.PATH ?? '', ...measured, HOME: home, PIGEONS_URL: url, PIGEONS_API_KEY: KEY, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => (out += chunk))
    child.stderr.on('data', (chunk) => (err += chunk))
    child.stdin.end(typed)
    child.on('close', (code) => resolve({ code, out, err }))
  })
}
const requests = () => asked.map(({ method, path, body }) => [`${method} ${path}`, ...(body === undefined ? [] : [body])])

describe('templates push', () => {
  const SOURCE = 'export default function Template() { return <p>Hi</p> }\n'

  it('creates a template that is not there, from one file', async () => {
    writeFileSync(join(home, 'welcome.tsx'), SOURCE)
    reply = ({ method }) => (method === 'GET' ? refused(404, 'Not found') : { status: 201, body: { version: 1 } })
    const { code, out, err } = await pigeons(['templates', 'push', 'welcome.tsx', '--subject', 'Welcome'])
    expect([code, err]).toEqual([0, ''])
    expect(out).toContain('created  welcome  (v1)')
    expect(requests()).toEqual([['GET /v1/templates/welcome'], ['POST /v1/templates', { slug: 'welcome', name: 'welcome', subject: 'Welcome', body: SOURCE }]])
  })

  it('changes only the body of one that is there, unless a name or subject is given', async () => {
    writeFileSync(join(home, 'welcome.tsx'), SOURCE)
    reply = () => ({ body: { version: 4 } })
    expect((await pigeons(['templates', 'push', 'welcome.tsx'])).out).toContain('updated  welcome  (v4)')
    expect((await pigeons(['templates', 'push', 'welcome.tsx', '--name', 'Hello', '--subject', 'S'])).code).toBe(0)
    expect(requests().filter(([line]) => String(line).startsWith('PATCH'))).toEqual([
      ['PATCH /v1/templates/welcome', { body: SOURCE }],
      ['PATCH /v1/templates/welcome', { body: SOURCE, name: 'Hello', subject: 'S' }],
    ])
  })

  it('takes every template of a folder and leaves other files alone', async () => {
    mkdirSync(join(home, 'emails'))
    for (const name of ['a.tsx', 'b.jsx', 'notes.txt']) writeFileSync(join(home, 'emails', name), SOURCE)
    reply = () => ({ body: { version: 2 } })
    expect((await pigeons(['templates', 'push', 'emails'])).code).toBe(0)
    expect(asked.filter(({ method }) => method === 'PATCH').map(({ path }) => path).sort()).toEqual(['/v1/templates/a', '/v1/templates/b'])
  })

  it('says why a template was refused, and does not try to make a second one', async () => {
    writeFileSync(join(home, 'welcome.tsx'), SOURCE)
    reply = ({ method }) => (method === 'GET' ? { body: {} } : refused(400, 'The body does not compile'))
    const { code, err } = await pigeons(['templates', 'push', 'welcome.tsx'])
    expect([code, err.trim()]).toEqual([1, 'Failed: The body does not compile'])
    expect(asked.map(({ method }) => method)).toEqual(['GET', 'PATCH'])

    // Nor when it could not even find out whether the template is there
    asked.length = 0
    reply = () => refused(500, 'Something broke')
    expect((await pigeons(['templates', 'push', 'welcome.tsx'])).code).toBe(1)
    expect(asked.map(({ method }) => method)).toEqual(['GET'])
  })

  it('ends with an error for a file that is missing and a folder without templates', async () => {
    mkdirSync(join(home, 'empty'))
    expect((await pigeons(['templates', 'push', 'missing.tsx'])).code).toBe(1)
    const none = await pigeons(['templates', 'push', 'empty'])
    expect([none.code, none.err]).toEqual([1, expect.stringContaining('No .tsx or .jsx files')])
    expect(asked).toEqual([])
  })
})

describe('templates pull', () => {
  it('writes every template, past the first page, into the folder', async () => {
    reply = ({ path }) =>
      path.includes('cursor=')
        ? { body: { data: [{ slug: 'two', body: 'B' }], has_more: false, next_cursor: null } }
        : { body: { data: [{ slug: 'one', body: 'A' }], has_more: true, next_cursor: 'next' } }
    const { code, out } = await pigeons(['templates', 'pull', 'emails'])
    expect([code, out.includes('Pulled 2 template(s)')]).toEqual([0, true])
    expect([readFileSync(join(home, 'emails', 'one.tsx'), 'utf8'), readFileSync(join(home, 'emails', 'two.tsx'), 'utf8')]).toEqual(['A', 'B'])
  })

  it('never writes outside the folder, whatever a server calls a template', async () => {
    reply = () => ({ body: { data: [{ slug: '../outside', body: 'X' }], has_more: false } })
    expect((await pigeons(['templates', 'pull', 'emails'])).code).toBe(1)
    expect(() => readFileSync(join(home, 'outside.tsx'))).toThrow()
  })
})

describe('contacts import', () => {
  it('sends the people of a file the way the server takes them', async () => {
    // As a spreadsheet program writes it: a mark at the start, lines that end in \r\n, quotes around what holds a comma or a quote
    writeFileSync(join(home, 'people.csv'), '\ufeffEmail,First_Name,last_name,tags,Plan\r\na@example.com,Ana,"Silva, Costa","vip, beta",pro\r\n\r\nb@example.com,"Bo ""B"" Li",,,\r\n')
    reply = () => ({ body: { created: 2, skipped: 0 } })
    const { code, out, err } = await pigeons(['contacts', 'import', 'people.csv'])
    expect([code, err]).toEqual([0, ''])
    expect(out).toContain('Imported 2 contacts')
    expect(requests()).toEqual([['POST /v1/contacts/batch', [
      { email: 'a@example.com', firstName: 'Ana', lastName: 'Silva, Costa', tags: ['vip', 'beta'], properties: { plan: 'pro' } },
      { email: 'b@example.com', firstName: 'Bo "B" Li' },
    ]]])
  })

  it('sends a long list in parts of a thousand and adds up what was done', async () => {
    writeFileSync(join(home, 'people.csv'), ['email', ...Array.from({ length: 1001 }, (_, i) => `p${i}@example.com`)].join('\n'))
    reply = ({ body }) => ({ body: { created: body.length - 1, skipped: 1 } })
    expect((await pigeons(['contacts', 'import', 'people.csv'])).out).toContain('Imported 999 contacts (2 duplicates skipped)')
    expect(asked.map(({ body }) => body.length)).toEqual([1000, 1])
  })

  it('sends nothing from a file without people or without addresses', async () => {
    for (const [content, why] of [['email\n', 'at least one'], ['name\nAna\n', '"email" column']]) {
      writeFileSync(join(home, 'people.csv'), content)
      const { code, err } = await pigeons(['contacts', 'import', 'people.csv'])
      expect([code, err]).toEqual([1, expect.stringContaining(why)])
    }
    expect(asked).toEqual([])
  })
})

describe('an id that is not an id', () => {
  const ID = '../api-keys/key_1?a=b#c'
  const ONE = encodeURIComponent(ID)

  it.each<[string[], string]>([
    [['emails', 'get', ID], `GET /v1/emails/${ONE}`],
    [['domains', 'verify', ID], `GET /v1/domains/${ONE}/verify`],
    [['templates', 'get', ID], `GET /v1/templates/${ONE}`],
    [['templates', 'preview', ID], `POST /v1/templates/${ONE}/preview`],
    [['templates', 'delete', ID], `DELETE /v1/templates/${ONE}`],
    [['contacts', 'get', ID], `GET /v1/contacts/${ONE}`],
    [['contacts', 'delete', ID], `DELETE /v1/contacts/${ONE}`],
    [['contacts', 'unsubscribe', ID], `POST /v1/contacts/${ONE}/unsubscribe`],
    [['inboxes', 'get', ID], `GET /v1/inboxes/${ONE}`],
    [['inboxes', 'pause', ID], `POST /v1/inboxes/${ONE}/pause`],
    [['inboxes', 'resume', ID], `POST /v1/inboxes/${ONE}/resume`],
    [['inboxes', 'messages-list', ID], `GET /v1/inboxes/${ONE}/messages?limit=25`],
    [['inboxes', 'messages-get', 'inb_1', ID], `GET /v1/inboxes/inb_1/messages/${ONE}`],
    [['inboxes', 'messages-send', ID, '--to', 'a@example.com', '--subject', 'S', '--text', 'T'], `POST /v1/inboxes/${ONE}/messages`],
    [['inboxes', 'threads-list', ID], `GET /v1/inboxes/${ONE}/threads?limit=25`],
    [['inboxes', 'threads-get', 'inb_1', ID], `GET /v1/inboxes/inb_1/threads/${ONE}`],
    [['webhooks', 'get', ID], `GET /v1/webhooks/${ONE}`],
    [['webhooks', 'delete', ID], `DELETE /v1/webhooks/${ONE}`],
    [['campaigns', 'get', ID], `GET /v1/campaigns/${ONE}`],
    [['campaigns', 'send', ID], `POST /v1/campaigns/${ONE}/send`],
    [['campaigns', 'cancel', ID], `POST /v1/campaigns/${ONE}/cancel`],
    [['campaigns', 'stats', ID], `GET /v1/campaigns/${ONE}`],
    [['sequences', 'get', ID], `GET /v1/sequences/${ONE}`],
    [['sequences', 'activate', ID], `POST /v1/sequences/${ONE}/activate`],
    [['sequences', 'pause', ID], `POST /v1/sequences/${ONE}/pause`],
    [['sequences', 'enroll', ID, 'ctc_1'], `POST /v1/sequences/${ONE}/enroll`],
    [['sequences', 'enrollments', ID], `GET /v1/sequences/${ONE}/enrollments?limit=25`],
    [['topics', 'get', ID], `GET /v1/topics/${ONE}`],
    [['topics', 'delete', ID], `DELETE /v1/topics/${ONE}`],
  ])('stays one part of the address: %s', async (words, expected) => {
    await pigeons(words)
    expect(asked.map(({ method, path }) => `${method} ${path}`)).toEqual([expected])
  })

  it.each([['templates', 'delete', '..'], ['agent', 'delete', '..'], ['approvals', 'approve', '.'], ['task', 'cancel', '..'], ['org', 'suspend', '..']])('is refused before anything is asked: %s %s %s', async (...words) => {
    // An address reads `..` as one step up, however it is written, so these would reach another endpoint
    const { code } = await pigeons(words, { env: { PIGEONS_PLATFORM_KEY: KEY } })
    expect([code, asked]).toEqual([1, []])
  })
})

describe('a message that waits for approval', () => {
  it('is not called sent', async () => {
    reply = () => ({ status: 202, body: { status: 'held', approvalId: 'apr_1', message: 'Not sent' } })
    const { out } = await pigeons(['inboxes', 'messages-send', 'inb_1', '--to', 'a@example.com', '--subject', 'S', '--text', 'T'])
    expect(out).not.toContain('Sent')
    expect(out).toContain('pigeons approvals wait apr_1')
  })
})

describe('waiting, for a script to act on', () => {
  it.each([['approved', 0], ['rejected', 10], ['canceled', 10], ['pending', 11], ['expired', 12]])('an approval that is %s ends with %i', async (status, expected) => {
    reply = () => ({ body: { id: 'apr_1', status, decidedBy: null, decisionReason: null } })
    expect((await pigeons(['approvals', 'wait', 'apr_1', '--timeout', '0'])).code).toBe(expected)
    expect(asked.map(({ path }) => path)).toEqual(['/v1/approvals/apr_1?wait=0'])
  })

  it.each([['completed', 0], ['failed', 10], ['rejected', 10], ['canceled', 10], ['working', 11], ['input_required', 13]])('a task that is %s ends with %i', async (state, expected) => {
    reply = () => ({ body: { id: 'tsk_1', state, messages: [{ role: 'receiver', text: 'The result', data: null }] } })
    const { code, out, err } = await pigeons(['task', 'wait', 'tsk_1', '--timeout', '0'])
    expect(code).toBe(expected)
    // Only what the other agent answered goes to standard output, so it can be piped
    expect(out.trim()).toBe(state === 'working' ? '' : 'The result')
    expect(err).toContain(`${state} (tsk_1)`)
  })

  it('goes on asking until there is an answer', async () => {
    reply = () => ({ body: { id: 'apr_1', status: asked.length < 3 ? 'pending' : 'approved', decidedBy: 'person:a@example.com', decisionReason: null } })
    expect((await pigeons(['approvals', 'wait', 'apr_1'])).code).toBe(0)
    expect(asked.length).toBe(3)
  })
})

describe('tokens', () => {
  const connection = { status: 'needs_install', mode: 'socket', team: { name: 'Team' }, appId: 'A1', installUrl: 'https://slack.example/install', notify: null, approvers: [], error: null }

  it('are asked for, sent once, and never shown', async () => {
    reply = () => ({ body: connection })
    const { code, out, err } = await pigeons(['slack', 'connect', 'atlas'], { typed: 'config-secret\nbot-secret\n' })
    expect([code, err]).toEqual([0, ''])
    expect(requests()).toEqual([['POST /v1/agents/atlas/slack', { configToken: 'config-secret' }], ['POST /v1/agents/atlas/slack/tokens', { botToken: 'bot-secret' }]])
    expect(out).not.toContain('secret')
    expect(out).toContain('https://slack.example/install')
  })

  it('come from the environment when they are there', async () => {
    reply = () => ({ body: connection })
    expect((await pigeons(['slack', 'install', 'atlas'], { env: { PIGEONS_SLACK_BOT_TOKEN: 'bot-secret' } })).code).toBe(0)
    expect((await pigeons(['a2a', 'add', 'atlas', 'partner', '--card', 'https://p.example/card'], { env: { PIGEONS_A2A_KEY: 'partner-secret' } })).out).not.toContain('secret')
    expect((await pigeons(['a2a', 'add', 'atlas', 'open', '--card', 'https://o.example/card', '--no-key'])).code).toBe(0)
    expect(requests()).toEqual([
      ['POST /v1/agents/atlas/slack/install-link', {}],
      ['POST /v1/agents/atlas/slack/tokens', { botToken: 'bot-secret' }],
      ['POST /v1/agents/atlas/a2a/contacts', { name: 'partner', cardUrl: 'https://p.example/card', key: 'partner-secret' }],
      ['POST /v1/agents/atlas/a2a/contacts', { name: 'open', cardUrl: 'https://o.example/card' }],
    ])
  })

  it('are not made up when nothing is entered', async () => {
    const { code, err } = await pigeons(['slack', 'connect', 'atlas'])
    expect([code, err.trim(), asked]).toEqual([1, 'Failed: Nothing was entered', []])
  })
})
