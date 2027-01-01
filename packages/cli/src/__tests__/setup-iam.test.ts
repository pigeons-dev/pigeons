import { describe, it, expect } from 'vitest'
import { createServerUser, serverPolicy } from '../commands/setup-iam.js'

function fakeIam(handlers: Record<string, (input: any) => unknown>) {
  const calls: { name: string; input: any }[] = []
  return {
    calls,
    async send(command: any) {
      const name = command.constructor.name
      calls.push({ name, input: command.input })
      return handlers[name]?.(command.input) ?? {}
    },
  }
}

describe('serverPolicy', () => {
  it('allows only sending, domain management and reading inbound mail', () => {
    const policy = serverPolicy({ region: 'us-east-1', accountId: '123456789012', bucketName: 'inbound-bucket' })
    const actions = policy.Statement.flatMap((statement: any) => statement.Action)
    expect(actions).toContain('ses:SendEmail')
    expect(actions).toContain('s3:GetObject')
    for (const action of actions) expect(action).not.toMatch(/\*|Create(Bucket|Topic|ReceiptRule)|iam:/)
    expect(policy.Statement[0].Resource).toBe('arn:aws:ses:us-east-1:123456789012:*')
    expect(policy.Statement[2].Resource).toBe('arn:aws:s3:::inbound-bucket/inbound/*')
    // The one statement for the whole account only reads its settings
    expect(policy.Statement.filter((statement: any) => statement.Resource === '*').map((statement: any) => statement.Action)).toEqual(['ses:GetAccount'])
  })

  it('leaves out S3 when inbound mail is not set up', () => {
    const policy = serverPolicy({ region: 'us-east-1', accountId: '123456789012' })
    expect(policy.Statement.flatMap((statement: any) => statement.Action).join(' ')).not.toContain('s3:')
  })
})

describe('createServerUser', () => {
  const policy = serverPolicy({ region: 'us-east-1', accountId: '123456789012' })

  it('creates the user, attaches the policy and returns a new access key', async () => {
    const iam = fakeIam({
      CreateAccessKeyCommand: () => ({ AccessKey: { AccessKeyId: 'AKIAEXAMPLE', SecretAccessKey: 'secret-example' } }),
    })
    const result = await createServerUser(iam, { userName: 'pigeons-server-example-com', policy })

    expect(result).toEqual({
      status: 'created',
      userName: 'pigeons-server-example-com',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'secret-example',
    })
    expect(iam.calls.map((call) => call.name)).toEqual(['CreateUserCommand', 'PutUserPolicyCommand', 'CreateAccessKeyCommand'])
    expect(JSON.parse(iam.calls[1].input.PolicyDocument)).toEqual(policy)
  })

  it('updates the policy of an existing user without creating another key', async () => {
    const iam = fakeIam({
      CreateUserCommand: () => {
        throw Object.assign(new Error('exists'), { name: 'EntityAlreadyExistsException' })
      },
    })
    const result = await createServerUser(iam, { userName: 'pigeons-server-example-com', policy })

    expect(result).toEqual({ status: 'exists', userName: 'pigeons-server-example-com' })
    expect(iam.calls.map((call) => call.name)).toEqual(['CreateUserCommand', 'PutUserPolicyCommand'])
  })

  it('passes on a permission error, so the wizard can fall back', async () => {
    const iam = fakeIam({
      CreateUserCommand: () => {
        throw Object.assign(new Error('not authorized'), { name: 'AccessDenied' })
      },
    })
    await expect(createServerUser(iam, { userName: 'x', policy })).rejects.toThrow('not authorized')
  })
})
