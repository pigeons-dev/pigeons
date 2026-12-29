import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'

// The wizard a new operator starts with, run as a program against a stand-in for AWS that writes down what it is
// asked. No request reaches AWS: every client is sent to this machine.

const entry = fileURLToPath(new URL('../index.ts', import.meta.url))
const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href
const measured: Record<string, string> = process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}
const ACCOUNT = '111122223333'
const topic = (name: string, region = 'us-east-1') => `arn:aws:sns:${region}:${ACCOUNT}:${name}`

interface Asked {
  /** Such as `CreateTopic`, or `PUT /bucket` for S3 and `POST /v2/email/...` for SES */
  what: string
  params: Record<string, any>
  headers: Record<string, string | string[] | undefined>
}
interface Refusal {
  status: number
  code: string
}
const asked: Asked[] = []
/** What this AWS refuses, by the name of the request */
let refuse: Record<string, Refusal> = {}
/** Answers that differ from the usual ones */
let special: Record<string, unknown> = {}
let aws: Server
let url: string

const xml = (action: string, inner: string) => `<${action}Response><${action}Result>${inner}</${action}Result></${action}Response>`

beforeAll(async () => {
  aws = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const path = decodeURIComponent((req.url ?? '').split('?')[0])
      const form = String(req.headers['content-type']).startsWith('application/x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(raw)) : null
      const what = form ? form.Action : `${req.method} ${path.replace(/\/$/, '')}${req.url?.includes('?policy') ? '?policy' : ''}`
      const params = form ?? (raw.startsWith('{') ? JSON.parse(raw) : { raw })
      asked.push({ what, params, headers: req.headers })

      const refusal = refuse[what]
      if (refusal) {
        const { status, code } = refusal
        if (path.startsWith('/v2/')) return res.writeHead(status, { 'content-type': 'application/json', 'x-amzn-errortype': code }).end(JSON.stringify({ message: `${code}: not allowed` }))
        if (form) return res.writeHead(status, { 'content-type': 'text/xml' }).end(`<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${code}: not allowed</Message></Error></ErrorResponse>`)
        return res.writeHead(status, { 'content-type': 'application/xml' }).end(req.method === 'HEAD' ? undefined : `<Error><Code>${code}</Code><Message>${code}: not allowed</Message></Error>`)
      }
      if (path.startsWith('/v2/')) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(special[what] ?? (path === '/v2/email/identities' ? { DkimAttributes: { Tokens: ['tok1', 'tok2', 'tok3'] } } : {})))
      if (!form) return res.writeHead(200, { 'content-type': 'application/xml' }).end()
      const inner: Record<string, string> = {
        GetCallerIdentity: `<Account>${ACCOUNT}</Account><Arn>arn:aws:iam::${ACCOUNT}:user/operator</Arn><UserId>U</UserId>`,
        CreateTopic: `<TopicArn>${topic(form.Name)}</TopicArn>`,
        CreateAccessKey: '<AccessKey><UserName>u</UserName><AccessKeyId>SERVER-KEY</AccessKeyId><SecretAccessKey>server-secret</SecretAccessKey><Status>Active</Status></AccessKey>',
      }
      res.writeHead(200, { 'content-type': 'text/xml' }).end(xml(what, String(special[what] ?? inner[what] ?? '')))
    })
  })
  await new Promise<void>((resolve) => aws.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(aws.address() as { port: number }).port}`
})
afterAll(() => aws.close())
beforeEach(() => {
  asked.length = 0
  // No bucket is there at first
  refuse = { 'HEAD /pigeons-inbound-example-com': { status: 404, code: 'NotFound' } }
  special = {}
})

/** Runs the wizard, with these lines typed into it. */
function setup(words: string[] = [], { env = {}, typed = '' }: { env?: Record<string, string>; typed?: string } = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const home = mkdtempSync(join(tmpdir(), 'pigeons-setup-'))
    const child = spawn(process.execPath, ['--import', loader, entry, 'setup', 'aws', ...words], {
      cwd: home, stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '', ...measured, HOME: home, AWS_ENDPOINT_URL: url, AWS_MAX_ATTEMPTS: '1', AWS_ACCESS_KEY_ID: 'SETUP-KEY', AWS_SECRET_ACCESS_KEY: 'setup-secret', ...env },
    })
    let out = ''
    child.stdout.on('data', (chunk) => (out += chunk))
    child.stderr.on('data', (chunk) => (out += chunk))
    child.stdin.end(typed)
    child.on('close', (code) => resolve({ code, out }))
  })
}
const DOMAIN = ['--region', 'us-east-1', '--domain', 'example.com']
const request = (what: string) => asked.find((one) => one.what === what)
/** What the wizard says to put into the server's settings */
const settings = (out: string) => Object.fromEntries([...out.matchAll(/^ {2}(PIGEONS_[A-Z0-9_]+)=(.*)$/gm)].map((match) => [match[1], match[2]]))

describe('pigeons setup aws', () => {
  it('sets everything up in an account where nothing is there yet, and prints the settings that belong to it', async () => {
    const { code, out } = await setup(DOMAIN)
    expect(out).toContain('Setup complete')
    expect(code).toBe(0)
    expect(asked.map(({ what }) => what)).toEqual([
      'GetCallerIdentity', 'POST /v2/email/identities', 'POST /v2/email/configuration-sets', 'PUT /v2/email/account/suppression', 'CreateTopic',
      'POST /v2/email/configuration-sets/pigeons-tracking/event-destinations',
      'HEAD /pigeons-inbound-example-com', 'PUT /pigeons-inbound-example-com', 'PUT /pigeons-inbound-example-com?policy',
      'CreateTopic', 'CreateReceiptRuleSet', 'DescribeActiveReceiptRuleSet', 'SetActiveReceiptRuleSet', 'CreateReceiptRule',
      'CreateUser', 'PutUserPolicy', 'CreateAccessKey',
    ])
    expect(settings(out)).toEqual({
      PIGEONS_AWS_ACCESS_KEY_ID: 'SERVER-KEY', PIGEONS_AWS_SECRET_ACCESS_KEY: 'server-secret', PIGEONS_AWS_REGION: 'us-east-1', PIGEONS_FROM_EMAIL: 'noreply@example.com',
      PIGEONS_CONFIGURATION_SET: 'pigeons-tracking', PIGEONS_INBOUND_S3_BUCKET: 'pigeons-inbound-example-com', PIGEONS_INBOUND_S3_KEY_PREFIX: 'inbound/',
      PIGEONS_SNS_TOPIC_ARNS: `${topic('pigeons-events-example-com')},${topic('pigeons-inbound-example-com')}`,
      PIGEONS_ENCRYPTION_KEY: expect.stringMatching(/^[A-Za-z0-9+/]{43}=$/),
    })
    // The keys of the person who sets it up are not for the server
    expect(out).not.toContain('SETUP-KEY')
    expect(out).not.toContain('setup-secret')
    for (const record of ['tok1._domainkey.example.com', '10 inbound-smtp.us-east-1.amazonaws.com', '_dmarc.example.com']) expect(out).toContain(record)
  })

  it('lets only SES of this account write into the bucket, and hands mail for the domain to it', async () => {
    await setup(DOMAIN)
    const policy = request('PUT /pigeons-inbound-example-com?policy')!.params
    expect(policy.Statement).toEqual([{
      Sid: 'AllowSESPut', Effect: 'Allow', Principal: { Service: 'ses.amazonaws.com' }, Action: 's3:PutObject', Resource: 'arn:aws:s3:::pigeons-inbound-example-com/*',
      Condition: { StringEquals: { 'AWS:SourceAccount': ACCOUNT } },
    }])
    const rule = request('CreateReceiptRule')!.params
    expect(Object.values(rule)).toEqual(expect.arrayContaining(['example.com', 'pigeons-inbound-example-com', 'inbound/', topic('pigeons-inbound-example-com')]))
    expect(rule['Rule.ScanEnabled']).toBe('true')
    // S3 says that a message is there. An action of its own for SNS carries the message, and SES bounces what is over 150 KB
    expect(rule['Rule.Actions.member.1.S3Action.TopicArn']).toBe(topic('pigeons-inbound-example-com'))
    expect(Object.keys(rule).filter((name) => name.includes('SNSAction') || name.includes('member.2'))).toEqual([])
    const server = JSON.stringify(JSON.parse(request('PutUserPolicy')!.params.PolicyDocument))
    expect(server).toContain('arn:aws:s3:::pigeons-inbound-example-com/inbound/*')
    expect(server).not.toMatch(/"(s3|ses|sns|iam):\*"/)
  })

  it('does not use a bucket of somebody else that has the name it wants', async () => {
    // Anyone can guess the name, make the bucket first and open it to all. The mail of the domain would go to them.
    refuse = {}
    await setup(DOMAIN)
    expect(request('HEAD /pigeons-inbound-example-com')!.headers['x-amz-expected-bucket-owner']).toBe(ACCOUNT)
    expect(request('PUT /pigeons-inbound-example-com?policy')!.headers['x-amz-expected-bucket-owner']).toBe(ACCOUNT)

    // What S3 answers when the owner is another account
    asked.length = 0
    refuse = { 'HEAD /pigeons-inbound-example-com': { status: 403, code: 'Forbidden' }, [`HEAD /pigeons-inbound-example-com-${ACCOUNT}`]: { status: 404, code: 'NotFound' } }
    const { out } = await setup(DOMAIN)
    expect(settings(out).PIGEONS_INBOUND_S3_BUCKET).toBe(`pigeons-inbound-example-com-${ACCOUNT}`)
    expect(request(`PUT /pigeons-inbound-example-com-${ACCOUNT}?policy`)!.headers['x-amz-expected-bucket-owner']).toBe(ACCOUNT)

    // And when they made that one too: no bucket, and it is said
    asked.length = 0
    refuse = { 'HEAD /pigeons-inbound-example-com': { status: 403, code: 'Forbidden' }, [`HEAD /pigeons-inbound-example-com-${ACCOUNT}`]: { status: 403, code: 'Forbidden' } }
    const none = await setup(DOMAIN)
    expect(settings(none.out).PIGEONS_INBOUND_S3_BUCKET).toBeUndefined()
    expect(none.out).toContain('Manual Steps Required')
    expect(asked.some(({ what }) => what === 'CreateReceiptRule' || what.endsWith('?policy'))).toBe(false)
  })

  it('can be run again: it finds what is there, and does not make a second key', async () => {
    refuse = {
      'POST /v2/email/identities': { status: 400, code: 'AlreadyExistsException' }, 'POST /v2/email/configuration-sets': { status: 400, code: 'AlreadyExistsException' },
      'POST /v2/email/configuration-sets/pigeons-tracking/event-destinations': { status: 400, code: 'AlreadyExistsException' },
      CreateReceiptRuleSet: { status: 400, code: 'AlreadyExists' }, CreateReceiptRule: { status: 400, code: 'AlreadyExists' }, CreateUser: { status: 409, code: 'EntityAlreadyExists' },
    }
    special = {
      'GET /v2/email/identities/example.com': { DkimAttributes: { Tokens: ['old1'] } },
      'GET /v2/email/configuration-sets/pigeons-tracking/event-destinations': { EventDestinations: [{ Name: 'pigeons-sns-events', Enabled: true, MatchingEventTypes: ['BOUNCE'], SnsDestination: { TopicArn: topic('pigeons-events-example-com') } }] },
      DescribeActiveReceiptRuleSet: '<Metadata><Name>pigeons-inbound</Name></Metadata>',
    }
    const { code, out } = await setup(DOMAIN)
    expect([code, out.includes('Setup complete')]).toEqual([0, true])
    expect(out).toContain('old1._domainkey.example.com')
    expect(asked.map(({ what }) => what)).not.toContain('CreateAccessKey')
    expect(asked.map(({ what }) => what)).not.toContain('SetActiveReceiptRuleSet')
    expect(asked.map(({ what }) => what)).not.toContain('PUT /pigeons-inbound-example-com')
    expect(settings(out).PIGEONS_AWS_ACCESS_KEY_ID).toBe('<access key ID of pigeons-server-example-com>')
  })

  it('mends a rule of an earlier version, which bounces mail over 150 KB, and leaves the rest of it alone', async () => {
    refuse.CreateReceiptRule = { status: 400, code: 'AlreadyExists' }
    const store = '<member><S3Action><BucketName>old-bucket</BucketName><ObjectKeyPrefix>inbound/</ObjectKeyPrefix></S3Action></member>'
    const old = (actions: string) => `<Rule><Name>pigeons-example-com</Name><Enabled>true</Enabled><ScanEnabled>true</ScanEnabled><Recipients><member>example.com</member><member>support@example.net</member></Recipients><Actions>${actions}</Actions></Rule>`
    special.DescribeReceiptRule = old(`${store}<member><SNSAction><TopicArn>${topic('old-topic')}</TopicArn><Encoding>UTF-8</Encoding></SNSAction></member>`)
    const { out } = await setup(DOMAIN)
    expect(out).toContain('large mail is received now')
    const rule = request('UpdateReceiptRule')!.params
    expect(rule).toMatchObject({ 'Rule.Recipients.member.1': 'example.com', 'Rule.Recipients.member.2': 'support@example.net', 'Rule.Actions.member.1.S3Action.BucketName': 'old-bucket', 'Rule.Actions.member.1.S3Action.TopicArn': topic('old-topic') })
    expect(Object.keys(rule).filter((name) => name.includes('SNSAction'))).toEqual([])

    // One that is right already is not touched
    asked.length = 0
    special.DescribeReceiptRule = old(store.replace('</ObjectKeyPrefix>', `</ObjectKeyPrefix><TopicArn>${topic('old-topic')}</TopicArn>`))
    expect((await setup(DOMAIN)).out).toContain('Setup complete')
    expect(request('UpdateReceiptRule')).toBeUndefined()
  })

  it('names the topic that bounces really go to when the account already sends them somewhere', async () => {
    // As with a second domain: the configuration set is there once, and its events keep going to the first topic
    refuse['POST /v2/email/configuration-sets/pigeons-tracking/event-destinations'] = { status: 400, code: 'AlreadyExistsException' }
    special['GET /v2/email/configuration-sets/pigeons-tracking/event-destinations'] = { EventDestinations: [{ Name: 'pigeons-sns-events', Enabled: true, MatchingEventTypes: ['BOUNCE'], SnsDestination: { TopicArn: topic('pigeons-events-first-example') } }] }
    const { out } = await setup(DOMAIN)
    expect(settings(out).PIGEONS_SNS_TOPIC_ARNS).toBe(`${topic('pigeons-events-first-example')},${topic('pigeons-inbound-example-com')}`)
  })

  it('leaves the rule set of somebody else active, and says what to do', async () => {
    special.DescribeActiveReceiptRuleSet = '<Metadata><Name>company-mail</Name></Metadata>'
    const { out } = await setup(DOMAIN)
    expect(asked.map(({ what }) => what)).not.toContain('SetActiveReceiptRuleSet')
    expect(out).toContain("Active rule set is 'company-mail', not overwriting")
  })

  it('goes on when it lacks a permission, names what is missing, and prints the policy when it cannot make a user', async () => {
    const denied = { status: 403, code: 'AccessDenied' }
    refuse = { ...refuse, 'POST /v2/email/identities': denied, 'POST /v2/email/configuration-sets': denied, 'PUT /v2/email/account/suppression': denied, 'PUT /pigeons-inbound-example-com': denied, CreateTopic: denied, CreateReceiptRuleSet: denied, SetActiveReceiptRuleSet: denied, CreateUser: denied }
    const { code, out } = await setup(DOMAIN)
    expect(code).toBe(0)
    for (const missing of ['ses:CreateEmailIdentity', 'ses:CreateConfigurationSet', 'ses:PutAccountSuppressionAttributes', 'sns:CreateTopic', 's3:CreateBucket', 'ses:CreateReceiptRuleSet', 'ses:SetActiveReceiptRuleSet']) expect(out).toContain(missing)
    expect(out).toContain('"Sid": "SendEmailAndManageDomains"')
    expect(settings(out)).toMatchObject({ PIGEONS_AWS_ACCESS_KEY_ID: 'SETUP-KEY' })
    expect(settings(out).PIGEONS_SNS_TOPIC_ARNS).toBeUndefined()
  })

  it('sets up sending alone where SES cannot receive mail, and asks for what it was not told', async () => {
    const { code, out } = await setup(['--no-iam-user'], { typed: 'eu-central-1\nexample.com\n' })
    expect(code).toBe(0)
    expect(out).toContain("Region 'eu-central-1' supports sending only")
    expect(asked.map(({ what }) => what).filter((what) => /Receipt|pigeons-inbound|User/.test(what))).toEqual([])
    expect(out).not.toContain('inbound-smtp')
    expect(settings(out)).toMatchObject({ PIGEONS_AWS_REGION: 'eu-central-1', PIGEONS_AWS_ACCESS_KEY_ID: 'SETUP-KEY' })
  })

  it('stops at once with keys that do not work, and without a domain', async () => {
    const none = await setup(['--region', 'us-east-1'], { typed: '\n' })
    expect([none.code, none.out.includes('Domain is required')]).toEqual([1, true])
    refuse = { GetCallerIdentity: { status: 403, code: 'InvalidClientTokenId' } }
    asked.length = 0
    const { code, out } = await setup(DOMAIN)
    expect([code, out.includes('Invalid AWS credentials'), asked.length]).toEqual([1, true, 1])
  })
})
