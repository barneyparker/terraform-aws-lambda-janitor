import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ResourceNotFoundException } from '@aws-sdk/client-lambda'

import { createHandler } from '../src/janitor.mjs'

/**
 * @typedef {import('../src/janitor.mjs').AliasReference} AliasReference
 * @typedef {import('../src/janitor.mjs').LambdaApi} LambdaApi
 * @typedef {import('../src/janitor.mjs').RequestOptions} RequestOptions
 * @typedef {import('../src/janitor.mjs').DeadlineContext} DeadlineContext
 * @typedef {import('../src/janitor.mjs').ScheduledEvent} ScheduledEvent
 */

/**
 * Configuration for a fake Lambda API.
 *
 * @typedef {{
 *   functions?: string[],
 *   versions?: Record<string, string[]>,
 *   aliases?: Record<string, AliasReference[]>,
 *   listFunctionsError?: Error,
 *   listErrors?: ReadonlyMap<string, Error>,
 *   deleteErrors?: ReadonlyMap<string, Error>,
 *   listDelayMs?: number,
 * }} FakeApiConfig
 */

/**
 * Recorded fake API call.
 *
 * @typedef {{
 *   operation: 'listFunctions' | 'listVersions' | 'listAliases' | 'deleteVersion',
 *   functionArn: string | null,
 *   version: string | null,
 * }} RecordedCall
 */

/**
 * Concurrency counters for the fake API.
 *
 * @typedef {{
 *   activeListAliases: number,
 *   maxActiveListAliases: number,
 * }} FakeApiStats
 */

/**
 * Fake Lambda API harness.
 *
 * @typedef {{
 *   api: LambdaApi,
 *   calls: RecordedCall[],
 *   signals: AbortSignal[],
 *   stats: FakeApiStats,
 * }} FakeApiHarness
 */

/**
 * EventBridge scheduled event used by tests.
 *
 * @type {ScheduledEvent}
 */
const event = {
  id: 'test-event',
  version: '0',
  account: '123456789012',
  time: '2026-01-01T03:00:00Z',
  region: 'eu-west-1',
  resources: [],
  source: 'aws.events',
  'detail-type': 'Scheduled Event',
  detail: {},
}

/**
 * Create a Lambda context with the given remaining time.
 *
 * @param {number} [remainingMs] - Remaining invocation time in milliseconds.
 * @returns {DeadlineContext} Fake Lambda context.
 */
const createContext = (remainingMs = 900_000) => ({
  getRemainingTimeInMillis: () => remainingMs,
})

/**
 * Wait for the given number of milliseconds.
 *
 * @param {number} ms - Delay in milliseconds.
 * @returns {Promise<void>} Resolves after the delay.
 */
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Create an Error with a specific name.
 *
 * @param {string} name - Error name.
 * @param {string} message - Error message.
 * @returns {Error} Error instance.
 */
const createNamedError = (name, message) => {
  const error = new Error(message)
  error.name = name
  return error
}

/**
 * Create a fake Lambda API for handler tests.
 *
 * @param {FakeApiConfig} [config] - Fake API configuration.
 * @returns {FakeApiHarness} Fake API harness.
 */
const createFakeApi = (config = {}) => {
  /** @type {RecordedCall[]} */
  const calls = []
  /** @type {AbortSignal[]} */
  const signals = []
  /** @type {FakeApiStats} */
  const stats = { activeListAliases: 0, maxActiveListAliases: 0 }

  /**
   * Record an API call.
   *
   * @param {RecordedCall['operation']} operation - API operation.
   * @param {string | null} functionArn - Function ARN, when applicable.
   * @param {string | null} version - Version, when applicable.
   * @param {RequestOptions} options - Request options.
   */
  const recordCall = (operation, functionArn, version, options) => {
    calls.push({ operation, functionArn, version })
    signals.push(options.signal)
  }

  /** @type {LambdaApi} */
  const api = {
    listFunctions: (options) => {
      recordCall('listFunctions', null, null, options)

      if (config.listFunctionsError !== undefined) {
        return Promise.reject(config.listFunctionsError)
      }

      return Promise.resolve(config.functions ?? [])
    },

    listVersions: async (funcArn, options) => {
      recordCall('listVersions', funcArn, null, options)
      await delay(config.listDelayMs ?? 0)

      const error = config.listErrors?.get(funcArn)

      if (error !== undefined) {
        throw error
      }

      return config.versions?.[funcArn] ?? []
    },

    listAliases: async (funcArn, options) => {
      recordCall('listAliases', funcArn, null, options)
      stats.activeListAliases += 1
      stats.maxActiveListAliases = Math.max(stats.maxActiveListAliases, stats.activeListAliases)

      try {
        await delay(config.listDelayMs ?? 0)

        const error = config.listErrors?.get(funcArn)

        if (error !== undefined) {
          throw error
        }

        return config.aliases?.[funcArn] ?? []
      } finally {
        stats.activeListAliases -= 1
      }
    },

    deleteVersion: (funcArn, version, options) => {
      recordCall('deleteVersion', funcArn, version, options)

      const error = config.deleteErrors?.get(`${funcArn}#${version}`)

      if (error !== undefined) {
        return Promise.reject(error)
      }

      return Promise.resolve()
    },
  }

  return { api, calls, signals, stats }
}

const funcA = 'arn:aws:lambda:eu-west-1:123456789012:function:a'
const funcB = 'arn:aws:lambda:eu-west-1:123456789012:function:b'

describe('createHandler', () => {
  it('deletes unaliased versions and keeps aliased versions', async () => {
    const harness = createFakeApi({
      functions: [funcA, funcB],
      versions: {
        [funcA]: ['1', '2', '3'],
        [funcB]: ['1'],
      },
      aliases: {
        [funcA]: [
          { name: 'live', version: '2' },
          { name: 'canary', version: '3' },
        ],
      },
    })
    const handler = createHandler({ api: harness.api })

    const summary = await handler(event, createContext())

    assert.equal(summary.functions, 2)
    assert.equal(summary.deleted, 2)
    assert.equal(summary.kept, 2)
    assert.equal(summary.failed, 0)
    assert.equal(summary.skipped, 0)
    assert.equal(summary.incomplete, false)
    assert.deepEqual(summary.failures, [])

    const deletedVersions = harness.calls
      .filter((call) => call.operation === 'deleteVersion')
      .map((call) => `${call.functionArn ?? ''}#${call.version ?? ''}`)
      .sort()

    assert.deepEqual(deletedVersions, [`${funcA}#1`, `${funcB}#1`].sort())
    assert.ok(harness.signals.length > 0)
    assert.ok(harness.signals.every((signal) => signal instanceof AbortSignal))
    assert.ok(harness.signals.every((signal) => !signal.aborted))
  })

  it('treats ResourceNotFoundException during delete as already deleted', async () => {
    const notFound = new ResourceNotFoundException({
      message: 'Version not found',
      $metadata: {},
    })
    const harness = createFakeApi({
      functions: [funcA],
      versions: { [funcA]: ['1'] },
      deleteErrors: new Map([[`${funcA}#1`, notFound]]),
    })
    const handler = createHandler({ api: harness.api })

    const summary = await handler(event, createContext())

    assert.equal(summary.deleted, 1)
    assert.equal(summary.failed, 0)
    assert.deepEqual(summary.failures, [])
  })

  it('handles delete failures without failing the invocation and continues with other functions', async () => {
    const throttleError = createNamedError('TooManyRequestsException', 'Rate exceeded')
    const harness = createFakeApi({
      functions: [funcA, funcB],
      versions: {
        [funcA]: ['1', '2', '3'],
        [funcB]: ['1'],
      },
      deleteErrors: new Map([[`${funcA}#2`, throttleError]]),
    })
    const handler = createHandler({ api: harness.api })

    const summary = await handler(event, createContext())

    assert.equal(summary.functions, 2)
    assert.equal(summary.deleted, 2)
    assert.equal(summary.failed, 1)
    assert.equal(summary.incomplete, false)
    assert.deepEqual(summary.failures, [
      {
        operation: 'cleanFunction',
        functionArn: funcA,
        version: '2',
        error: { name: 'TooManyRequestsException', message: 'Rate exceeded' },
      },
    ])

    const deleteCalls = harness.calls
      .filter((call) => call.operation === 'deleteVersion')
      .map((call) => `${call.functionArn ?? ''}#${call.version ?? ''}`)
      .sort()

    assert.deepEqual(deleteCalls, [`${funcA}#1`, `${funcA}#2`, `${funcB}#1`].sort())
    assert.ok(!deleteCalls.includes(`${funcA}#3`))
  })

  it('skips a function when alias or version listing fails and cleans other functions', async () => {
    const listError = createNamedError('TooManyRequestsException', 'Rate exceeded')
    const harness = createFakeApi({
      functions: [funcA, funcB],
      versions: {
        [funcA]: ['1'],
        [funcB]: ['1'],
      },
      listErrors: new Map([[funcA, listError]]),
    })
    const handler = createHandler({ api: harness.api })

    const summary = await handler(event, createContext())

    assert.equal(summary.deleted, 1)
    assert.equal(summary.failed, 1)
    assert.deepEqual(summary.failures, [
      {
        operation: 'cleanFunction',
        functionArn: funcA,
        version: null,
        error: { name: 'TooManyRequestsException', message: 'Rate exceeded' },
      },
    ])

    const funcADeletes = harness.calls.filter(
      (call) => call.operation === 'deleteVersion' && call.functionArn === funcA,
    )
    const funcBDeletes = harness.calls.filter(
      (call) => call.operation === 'deleteVersion' && call.functionArn === funcB,
    )

    assert.equal(funcADeletes.length, 0)
    assert.equal(funcBDeletes.length, 1)
  })

  it('handles listFunctions failures without failing the invocation', async () => {
    const listError = createNamedError('ThrottlingException', 'Rate exceeded')
    const harness = createFakeApi({ listFunctionsError: listError })
    const handler = createHandler({ api: harness.api })

    const summary = await handler(event, createContext())

    assert.equal(summary.functions, 0)
    assert.equal(summary.deleted, 0)
    assert.equal(summary.failed, 1)
    assert.deepEqual(summary.failures, [
      {
        operation: 'listFunctions',
        functionArn: null,
        version: null,
        error: { name: 'ThrottlingException', message: 'Rate exceeded' },
      },
    ])
  })

  it('skips work when the deadline is already reached', async () => {
    const harness = createFakeApi({ functions: [funcA] })
    const handler = createHandler({ api: harness.api, deadlineMarginMs: 30_000 })

    const summary = await handler(event, createContext(30_000))

    assert.equal(summary.functions, 0)
    assert.equal(summary.incomplete, true)
    assert.equal(harness.calls.length, 0)
  })

  it('limits concurrent function cleanup', async () => {
    const functions = Array.from(
      { length: 8 },
      (_, index) => `arn:aws:lambda:eu-west-1:123456789012:function:${index}`,
    )
    const versions = Object.fromEntries(functions.map((funcArn) => [funcArn, ['1']]))
    const harness = createFakeApi({ functions, versions, listDelayMs: 10 })
    const handler = createHandler({ api: harness.api, concurrency: 2 })

    const summary = await handler(event, createContext())

    assert.equal(summary.deleted, 8)
    assert.equal(summary.failed, 0)
    assert.ok(harness.stats.maxActiveListAliases <= 2)
  })
})
