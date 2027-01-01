// Kept apart from the server helper: the server imports SES, so a mock that imported the server would never load.

/** Stands in for SES: remembers which domains exist, and records what was sent. */
export const ses = {
  identities: new Set<string>(),
  /** What SES says about the DKIM records of a domain. Left out, they were found */
  dkim: {} as Record<string, { SigningEnabled?: boolean; Status: string }>,
  sent: [] as any[],
  /** Runs before each send, so a test can slow it down or make it fail */
  beforeSend: undefined as undefined | ((input: any) => Promise<void>),
}

/** What the real one reads of a message. Anything else it leaves out without a word, so here it is an error */
const READ = ['FromEmailAddress', 'FromEmailAddressIdentityArn', 'Destination', 'ReplyToAddresses', 'FeedbackForwardingEmailAddress', 'Content', 'EmailTags', 'ConfigurationSetName', 'ListManagementOptions']
/** Headers that SES writes itself. It refuses a message that brings one */
const ITS_OWN = ['bcc', 'cc', 'content-disposition', 'content-type', 'date', 'from', 'message-id', 'mime-version', 'reply-to', 'return-path', 'subject', 'to']

function check(input: any) {
  const wrong = (why: string) => Object.assign(new Error(why), { name: 'BadRequestException' })
  const unread = Object.keys(input).filter((name) => !READ.includes(name))
  if (unread.length > 0) throw wrong(`SES does not read ${unread.join(', ')}`)
  const headers = (input.Content?.Simple?.Headers ?? []) as Array<{ Name: string; Value: string }>
  if (headers.length > 15) throw wrong('At most 15 headers')
  for (const { Name, Value } of headers) {
    if (ITS_OWN.includes(Name.toLowerCase())) throw wrong(`${Name} is not allowed as a custom header`)
    if (!/^[!-9;-~]{1,126}$/.test(Name) || !/^[ -~]{0,995}$/.test(Value) || Name.length + Value.length > 996) throw wrong(`${Name} is not a valid header`)
  }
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
          check(input)
          await ses.beforeSend?.(input)
          ses.sent.push(input)
          return { MessageId: `0100${String(++ids).padStart(12, '0')}-ce39b047-5f21-443a-85ba-708bf63f816f-000000` }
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
