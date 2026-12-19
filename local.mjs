import { handler } from './src/index.mjs'

/**
 * Local EventBridge scheduled event used to invoke the handler.
 *
 * @type {import('aws-lambda').EventBridgeEvent<'Scheduled Event', Record<string, never>>}
 */
const event = {
  id: 'local',
  version: '0',
  account: '000000000000',
  time: '1970-01-01T00:00:00Z',
  region: 'local',
  resources: [],
  source: 'aws.events',
  'detail-type': 'Scheduled Event',
  detail: {},
}

/**
 * Local Lambda context used for deadline calculations.
 */
const context = {
  getRemainingTimeInMillis: () => 900_000,
}

const result = await handler(event, context)
console.log(result)
