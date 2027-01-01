import { z } from 'zod'
import { parseEncryptionKey } from './utils/secret-box.js'

const configSchema = z.object({
  port: z.coerce.number().default(3891),
  databaseUrl: z.string().optional(),
  aws: z
    .object({
      // Optional: without static keys the AWS SDK uses its default credentials, such as an IAM role
      accessKeyId: z.string().min(1).optional(),
      secretAccessKey: z.string().min(1).optional(),
      region: z.string().min(1, 'PIGEONS_AWS_REGION is required'),
    })
    .refine((aws) => Boolean(aws.accessKeyId) === Boolean(aws.secretAccessKey), {
      message: 'Set both PIGEONS_AWS_ACCESS_KEY_ID and PIGEONS_AWS_SECRET_ACCESS_KEY, or neither to use an IAM role',
    }),
  fromEmail: z.string().email('PIGEONS_FROM_EMAIL must be a valid email'),
  apiKey: z
    .string()
    .regex(/^pgn_[A-Za-z0-9_-]{32,}$/, 'PIGEONS_API_KEY must be pgn_ followed by at least 32 letters, digits, - or _')
    .refine((value) => !value.startsWith('pgn_plat_'), {
      message: 'PIGEONS_API_KEY is an organization key. Set a pgn_plat_ key as PIGEONS_PLATFORM_KEY instead',
    })
    .optional(),
  // Turns on multi-tenant mode: this key creates and manages organizations
  platformKey: z
    .string()
    .regex(
      /^pgn_plat_[A-Za-z0-9_-]{32,}$/,
      'PIGEONS_PLATFORM_KEY must be pgn_plat_ followed by at least 32 letters, digits, - or _',
    )
    .optional(),
  /** Days to keep the audit log. 90 when not set */
  auditDays: z.coerce.number().int().positive().optional(),
  /** Days to keep finished jobs, webhook deliveries and daily counts. 30 when not set */
  retentionDays: z.coerce.number().int().positive().optional(),
  encryptionKey: z
    .string()
    .refine((value) => parseEncryptionKey(value) !== null, {
      message: 'PIGEONS_ENCRYPTION_KEY must be 32 random bytes as base64. Create one with: openssl rand -base64 32',
    })
    .optional(),
  previousEncryptionKeys: z
    .array(
      z.string().refine((value) => parseEncryptionKey(value) !== null, {
        message: 'PIGEONS_PREVIOUS_ENCRYPTION_KEYS must be a comma-separated list of base64 keys of 32 bytes',
      }),
    )
    .optional(),
  workerPollInterval: z.coerce.number().default(1000),
  configurationSet: z.string().optional(),
  inboundS3Bucket: z.string().optional(),
  inboundS3KeyPrefix: z.string().optional(),
  snsTopicArns: z.array(z.string()).optional(),
  /** Where Slack's API is. Only changed in tests */
  slackApiUrl: z.string().url().optional(),
  openTracking: z.boolean().default(false),
  /** Offers the tools to MCP clients over HTTP at /mcp. On unless PIGEONS_MCP is off */
  mcp: z.boolean().optional(),
  /** Pauses an organization whose mail bounces or is reported as spam too often. On unless PIGEONS_SENDING_PROTECTION is off */
  sendingProtection: z.boolean().optional(),
  /**
   * How many proxies stand in front of the server (PIGEONS_TRUST_PROXY). They name the caller in X-Forwarded-For.
   * Without one, anyone could write that header, so it is only read when this is set.
   */
  trustProxy: z.coerce.number().int().min(0).max(10).optional(),
  baseUrl: z.string().optional(),
  rateLimits: z.object({
    emails: z.number(),
    domains: z.number(),
    apiKeys: z.number(),
    templates: z.number(),
    contacts: z.number(),
    inboxes: z.number(),
    webhooks: z.number(),
    campaigns: z.number(),
    sequences: z.number(),
    topics: z.number(),
    agents: z.number().optional(),
  }).optional(),
})

export type Config = z.infer<typeof configSchema>

export function loadConfig(): Config {
  const result = configSchema.safeParse({
    port: process.env.PIGEONS_PORT,
    databaseUrl: process.env.PIGEONS_DATABASE_URL,
    aws: {
      accessKeyId: process.env.PIGEONS_AWS_ACCESS_KEY_ID || undefined,
      secretAccessKey: process.env.PIGEONS_AWS_SECRET_ACCESS_KEY || undefined,
      region: process.env.PIGEONS_AWS_REGION,
    },
    fromEmail: process.env.PIGEONS_FROM_EMAIL,
    apiKey: process.env.PIGEONS_API_KEY || undefined,
    platformKey: process.env.PIGEONS_PLATFORM_KEY || undefined,
    auditDays: process.env.PIGEONS_AUDIT_DAYS || undefined,
    retentionDays: process.env.PIGEONS_RETENTION_DAYS || undefined,
    encryptionKey: process.env.PIGEONS_ENCRYPTION_KEY || undefined,
    previousEncryptionKeys: process.env.PIGEONS_PREVIOUS_ENCRYPTION_KEYS?.split(',')
      .map((key) => key.trim())
      .filter(Boolean),
    workerPollInterval: process.env.PIGEONS_WORKER_POLL_INTERVAL,
    configurationSet: process.env.PIGEONS_CONFIGURATION_SET,
    inboundS3Bucket: process.env.PIGEONS_INBOUND_S3_BUCKET,
    inboundS3KeyPrefix: process.env.PIGEONS_INBOUND_S3_KEY_PREFIX,
    snsTopicArns: process.env.PIGEONS_SNS_TOPIC_ARNS?.split(',').map((arn) => arn.trim()).filter(Boolean),
    slackApiUrl: process.env.PIGEONS_SLACK_API_URL || undefined,
    // Only these mean yes. Any text used to, and so did "false"
    openTracking: ['true', '1', 'yes', 'on'].includes((process.env.PIGEONS_OPEN_TRACKING ?? '').trim().toLowerCase()),
    trustProxy: process.env.PIGEONS_TRUST_PROXY || undefined,
    sendingProtection: !['false', '0', 'no', 'off'].includes((process.env.PIGEONS_SENDING_PROTECTION ?? '').trim().toLowerCase()),
    baseUrl: process.env.PIGEONS_BASE_URL,
    mcp: !['false', '0', 'no', 'off'].includes((process.env.PIGEONS_MCP ?? '').trim().toLowerCase()),
  })

  if (!result.success) {
    // Named the way it is set: PIGEONS_AWS_REGION, not aws.region
    const variable = (path: PropertyKey[]) =>
      `PIGEONS_${path.filter((part) => typeof part === 'string').join('_').replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`
    const missing = (i: { code?: string; input?: unknown; message: string }) => i.code === 'invalid_type' && i.message.endsWith('received undefined')
    const errors = result.error.issues.map((i) => `  - ${variable(i.path)}: ${missing(i) ? 'is not set, and the server needs it' : i.message}`)
    console.error('Configuration errors:\n' + errors.join('\n'))
    process.exit(1)
  }

  return result.data
}
