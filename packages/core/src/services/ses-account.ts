import { GetAccountCommand, SESv2Client } from '@aws-sdk/client-sesv2'
import { awsClientConfig } from '../utils/aws.js'
import type { Config } from '../config.js'

/**
 * Says so at startup when the SES account does not keep bounced and complained addresses from being written to by
 * itself. Pigeons has its own list for each organization; the one of the account is what still holds when something
 * gets past it. Without the permission to ask (ses:GetAccount) nothing is said.
 */
export async function warnWithoutAccountSuppression(config: Config): Promise<void> {
  try {
    const account = await new SESv2Client(awsClientConfig(config)).send(new GetAccountCommand({}))
    const reasons = account.SuppressionAttributes?.SuppressedReasons ?? []
    if (reasons.includes('BOUNCE') && reasons.includes('COMPLAINT')) return
    console.warn(
      'The SES account does not suppress bounced and complained addresses by itself. Turn it on with `pigeons setup aws`, ' +
        'or in the SES console under Suppression list.',
    )
  } catch {
    // Not allowed to ask, or SES cannot be reached: the server works the same
  }
}
