// Kept apart from the server helper: the server imports SES, so a mock that imported the server would never load.

/** Stands in for SES: remembers which domains exist, and records what was sent. */
export const ses = {
  identities: new Set<string>(),
  /** What SES says about the DKIM records of a domain. Left out, they were found */
  dkim: {} as Record<string, { SigningEnabled?: boolean; Status: string }>,
  sent: [] as any[],
  /** Runs before each send, so a test can slow it down or make it fail */
  beforeSend: undefined as undefined | (() => Promise<void>),
}

/** Counted apart from `sent`, which tests empty: two messages must never share an id */
let ids = 0

export function mockSes() {
  const named = (name: string) => Object.assign(new Error(name), { name })
  const command = (kind: string) =>
    class {
      kind = kind
      constructor(public input: any) {}
    }
  return {
    SESv2Client: class {
      async send({ kind, input }: { kind: string; input: any }) {
        if (kind === 'send') {
          await ses.beforeSend?.()
          ses.sent.push(input)
          return { MessageId: `ses-${++ids}` }
        }
        const known = ses.identities.has(input.EmailIdentity)
        if (kind === 'create') {
          if (known) throw named('AlreadyExistsException')
          ses.identities.add(input.EmailIdentity)
        } else if (!known) {
          throw named('NotFoundException')
        }
        if (kind === 'delete') ses.identities.delete(input.EmailIdentity)
        return { DkimAttributes: { Tokens: ['a', 'b', 'c'], ...(ses.dkim[input.EmailIdentity] ?? { SigningEnabled: true, Status: 'SUCCESS' }) } }
      }
    },
    SendEmailCommand: command('send'),
    CreateEmailIdentityCommand: command('create'),
    GetEmailIdentityCommand: command('get'),
    DeleteEmailIdentityCommand: command('delete'),
    PutEmailIdentityMailFromAttributesCommand: command('get'),
  }
}
