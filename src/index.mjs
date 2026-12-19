import { LambdaClient } from '@aws-sdk/client-lambda'

import { createHandler } from './janitor.mjs'
import { createLambdaApi } from './lambda-api.mjs'

const lambda = new LambdaClient({
  maxAttempts: 10,
  retryMode: 'standard',
})

/**
 * Lambda handler invoked by the EventBridge schedule.
 */
export const handler = createHandler({ api: createLambdaApi(lambda) })
