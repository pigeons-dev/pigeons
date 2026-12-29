import { CreateAccessKeyCommand, CreateUserCommand, PutUserPolicyCommand } from '@aws-sdk/client-iam'

const POLICY_NAME = 'pigeons-server'

/**
 * The permissions a running Pigeons server needs, and nothing else: send email and manage sending domains in one
 * region, and read inbound mail from one bucket. The setup credentials can create buckets, topics and receipt
 * rules, which the server never does.
 */
export function serverPolicy(opts: { region: string; accountId: string; bucketName?: string }) {
  const statements: Record<string, unknown>[] = [
    {
      Sid: 'SendEmailAndManageDomains',
      Effect: 'Allow',
      Action: [
        'ses:SendEmail',
        'ses:SendRawEmail',
        'ses:GetEmailIdentity',
        'ses:CreateEmailIdentity',
        'ses:DeleteEmailIdentity',
        'ses:PutEmailIdentityMailFromAttributes',
      ],
      Resource: `arn:aws:ses:${opts.region}:${opts.accountId}:*`,
    },
    {
      // Read only, and only to say at startup whether the account suppresses bounced addresses by itself
      Sid: 'ReadAccountSettings',
      Effect: 'Allow',
      Action: 'ses:GetAccount',
      Resource: '*',
    },
  ]
  if (opts.bucketName) {
    statements.push({
      Sid: 'ReadInboundMail',
      Effect: 'Allow',
      Action: 's3:GetObject',
      Resource: `arn:aws:s3:::${opts.bucketName}/inbound/*`,
    })
  }
  return { Version: '2012-10-17', Statement: statements }
}

interface IamSender {
  send(command: unknown): Promise<any>
}

export type ServerUserResult =
  | { status: 'created'; userName: string; accessKeyId: string; secretAccessKey: string }
  | { status: 'exists'; userName: string }

/**
 * Creates an IAM user for the server with only the server policy, and an access key for it. When the user
 * already exists its policy is updated, and no new key is made: IAM allows two keys per user, and the first
 * one is already in use.
 */
export async function createServerUser(
  iam: IamSender,
  opts: { userName: string; policy: object },
): Promise<ServerUserResult> {
  let existed = false
  try {
    await iam.send(new CreateUserCommand({ UserName: opts.userName }))
  } catch (err: any) {
    if (err?.name !== 'EntityAlreadyExistsException' && err?.name !== 'EntityAlreadyExists') throw err
    existed = true
  }

  await iam.send(
    new PutUserPolicyCommand({
      UserName: opts.userName,
      PolicyName: POLICY_NAME,
      PolicyDocument: JSON.stringify(opts.policy),
    }),
  )

  if (existed) return { status: 'exists', userName: opts.userName }

  const created = await iam.send(new CreateAccessKeyCommand({ UserName: opts.userName }))
  const accessKeyId = created.AccessKey?.AccessKeyId
  const secretAccessKey = created.AccessKey?.SecretAccessKey
  if (!accessKeyId || !secretAccessKey) throw new Error('IAM did not return an access key')
  return { status: 'created', userName: opts.userName, accessKeyId, secretAccessKey }
}
