import type { Config } from '../config.js'

/**
 * Options for AWS SDK clients. With PIGEONS_AWS_ACCESS_KEY_ID and PIGEONS_AWS_SECRET_ACCESS_KEY the server uses
 * those keys. Without them the AWS SDK finds credentials itself: an IAM role on EC2, ECS or EKS, or the
 * standard AWS_* variables. A role is the safer choice, because there is no long-lived secret to leak.
 */
export function awsClientConfig(config: Config) {
  const { region, accessKeyId, secretAccessKey } = config.aws
  if (accessKeyId && secretAccessKey) return { region, credentials: { accessKeyId, secretAccessKey } }
  return { region }
}
