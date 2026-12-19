import { ResourceNotFoundException } from '@aws-sdk/client-lambda'

const DEFAULT_CONCURRENCY = 4
const DEADLINE_MARGIN_MS = 30_000

/**
 * Options passed to every Lambda API call.
 *
 * @typedef {{ signal: AbortSignal }} RequestOptions
 */

/**
 * A Lambda version referenced by an alias.
 *
 * @typedef {{ name: string, version: string }} AliasReference
 */

/**
 * Minimal Lambda API used by the janitor.
 *
 * @typedef {{
 *   listFunctions: (options: RequestOptions) => Promise<string[]>,
 *   listVersions: (funcArn: string, options: RequestOptions) => Promise<string[]>,
 *   listAliases: (funcArn: string, options: RequestOptions) => Promise<AliasReference[]>,
 *   deleteVersion: (funcArn: string, version: string, options: RequestOptions) => Promise<void>,
 * }} LambdaApi
 */

/**
 * Summary of an error that occurred during cleanup.
 *
 * @typedef {{ name: string, message: string }} ErrorSummary
 */

/**
 * @typedef {'listFunctions' | 'cleanFunction'} FailureOperation
 */

/**
 * Details of a failed cleanup operation.
 *
 * @typedef {{
 *   operation: FailureOperation,
 *   functionArn: string | null,
 *   version: string | null,
 *   error: ErrorSummary,
 * }} FailureRecord
 */

/**
 * Result of cleaning one Lambda function.
 *
 * @typedef {{
 *   deleted: number,
 *   kept: number,
 *   skipped: boolean,
 *   failure: FailureRecord | null,
 * }} FunctionCleanupResult
 */

/**
 * Summary returned by a janitor invocation.
 *
 * @typedef {{
 *   functions: number,
 *   deleted: number,
 *   kept: number,
 *   failed: number,
 *   skipped: number,
 *   incomplete: boolean,
 *   failures: FailureRecord[],
 * }} CleanupSummary
 */

/**
 * The subset of the Lambda context needed for deadline management.
 *
 * @typedef {Pick<import('aws-lambda').Context, 'getRemainingTimeInMillis'>} DeadlineContext
 */

/**
 * EventBridge scheduled event received by the Lambda handler.
 *
 * @typedef {import('aws-lambda').EventBridgeEvent<'Scheduled Event', Record<string, never>>} ScheduledEvent
 */

/**
 * Janitor Lambda handler signature.
 *
 * @typedef {(event: ScheduledEvent, context: DeadlineContext) => Promise<CleanupSummary>} JanitorHandler
 */

/**
 * Options for creating a janitor handler.
 *
 * @typedef {{
 *   api: LambdaApi,
 *   concurrency?: number,
 *   deadlineMarginMs?: number,
 * }} CreateHandlerOptions
 */

/**
 * Convert an unknown thrown value into a serialisable error summary.
 *
 * @param {unknown} error - Thrown value.
 * @returns {ErrorSummary} Error summary.
 */
const toErrorSummary = (error) => {
  if (error instanceof Error) {
    return { name: error.name, message: error.message }
  }
  return { name: 'UnknownError', message: String(error) }
}

/**
 * Create a failure record.
 *
 * @param {FailureOperation} operation - Operation that failed.
 * @param {unknown} error - Thrown value.
 * @param {string | null} functionArn - Lambda function ARN, when applicable.
 * @param {string | null} version - Lambda version, when applicable.
 * @returns {FailureRecord} Failure record.
 */
const createFailure = (operation, error, functionArn, version) => ({
  operation,
  functionArn,
  version,
  error: toErrorSummary(error),
})

/**
 * Create an empty cleanup summary.
 *
 * @returns {CleanupSummary} Empty summary.
 */
const createSummary = () => ({
  functions: 0,
  deleted: 0,
  kept: 0,
  failed: 0,
  skipped: 0,
  incomplete: false,
  failures: [],
})

/**
 * Create an abort signal that fires before the Lambda times out.
 *
 * @param {DeadlineContext} context - Lambda invocation context.
 * @param {number} marginMs - Safety margin in milliseconds.
 * @returns {{ signal: AbortSignal, release: () => void }} Deadline signal and timer cleanup callback.
 */
const createDeadline = (context, marginMs) => {
  const remainingMs = context.getRemainingTimeInMillis()
  const budgetMs = Math.max(0, remainingMs - marginMs)
  const controller = new AbortController()

  if (budgetMs === 0) {
    controller.abort()
    return { signal: controller.signal, release: () => {} }
  }

  const timer = setTimeout(() => controller.abort(), budgetMs)
  timer.unref()

  return {
    signal: controller.signal,
    release: () => clearTimeout(timer),
  }
}

/**
 * Run `fn` over `items` with at most `limit` calls in flight, preserving order.
 *
 * @template T
 * @template R
 * @param {readonly T[]} items - Items to process.
 * @param {number} limit - Maximum number of concurrent calls.
 * @param {(item: T) => Promise<R>} fn - Function to run for each item.
 * @returns {Promise<R[]>} Results in the same order as `items`.
 */
const mapLimit = async (items, limit, fn) => {
  /** @type {R[]} */
  const results = []
  let nextIndex = 0

  /**
   * Pull items from the shared queue until none remain.
   *
   * @returns {Promise<void>} Resolves when the queue is drained.
   */
  const runWorker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex
      nextIndex += 1
      const item = items[index]

      if (item === undefined) {
        throw new Error(`Unexpected missing item at index ${index}`)
      }

      results[index] = await fn(item)
    }
  }

  const workerCount = Math.max(1, Math.min(limit, items.length))
  /** @type {Promise<void>[]} */
  const workers = []

  for (let i = 0; i < workerCount; i += 1) {
    workers.push(runWorker())
  }

  await Promise.all(workers)
  return results
}

/**
 * Delete versions that are not referenced by any alias.
 *
 * @param {LambdaApi} api - Lambda API implementation.
 * @param {string} funcArn - Lambda function ARN.
 * @param {AliasReference[]} aliases - Versions referenced by aliases.
 * @param {string[]} versions - Published versions, excluding $LATEST.
 * @param {AbortSignal} signal - Deadline abort signal.
 * @returns {Promise<FunctionCleanupResult>} Cleanup result.
 */
const pruneVersions = async (api, funcArn, aliases, versions, signal) => {
  /** @type {Map<string, string>} */
  const aliasedVersions = new Map()

  for (const alias of aliases) {
    if (!aliasedVersions.has(alias.version)) {
      aliasedVersions.set(alias.version, alias.name)
    }
  }

  console.info(`cleaning function: ${funcArn}`)
  console.info(`versions: ${versions.length}, alias references: ${aliases.length}`)

  let deleted = 0
  let kept = 0

  for (const version of versions) {
    if (signal.aborted) {
      return { deleted, kept, skipped: true, failure: null }
    }

    const aliasName = aliasedVersions.get(version)

    if (aliasName !== undefined) {
      kept += 1
      console.info(`keeping  [${funcArn}] version [${version}] alias [${aliasName}]`)
      continue
    }

    try {
      await api.deleteVersion(funcArn, version, { signal })
      deleted += 1
      console.info(`deleting [${funcArn}] version [${version}]`)
    } catch (error) {
      if (signal.aborted) {
        return { deleted, kept, skipped: true, failure: null }
      }

      if (error instanceof ResourceNotFoundException) {
        deleted += 1
        console.info(`deleting [${funcArn}] version [${version}] (already deleted)`)
        continue
      }

      return {
        deleted,
        kept,
        skipped: false,
        failure: createFailure('cleanFunction', error, funcArn, version),
      }
    }
  }

  return { deleted, kept, skipped: false, failure: null }
}

/**
 * Clean one Lambda function by deleting all unaliased published versions.
 *
 * @param {LambdaApi} api - Lambda API implementation.
 * @param {string} funcArn - Lambda function ARN.
 * @param {AbortSignal} signal - Deadline abort signal.
 * @returns {Promise<FunctionCleanupResult>} Cleanup result.
 */
const cleanFunction = async (api, funcArn, signal) => {
  if (signal.aborted) {
    return { deleted: 0, kept: 0, skipped: true, failure: null }
  }

  try {
    const [aliases, versions] = await Promise.all([
      api.listAliases(funcArn, { signal }),
      api.listVersions(funcArn, { signal }),
    ])

    return await pruneVersions(api, funcArn, aliases, versions, signal)
  } catch (error) {
    if (signal.aborted) {
      return { deleted: 0, kept: 0, skipped: true, failure: null }
    }

    return {
      deleted: 0,
      kept: 0,
      skipped: false,
      failure: createFailure('cleanFunction', error, funcArn, null),
    }
  }
}

/**
 * Clean a function without letting any failure escape to the worker pool.
 *
 * @param {LambdaApi} api - Lambda API implementation.
 * @param {string} funcArn - Lambda function ARN.
 * @param {AbortSignal} signal - Deadline abort signal.
 * @returns {Promise<FunctionCleanupResult>} Cleanup result.
 */
const cleanFunctionSafely = async (api, funcArn, signal) => {
  try {
    return await cleanFunction(api, funcArn, signal)
  } catch (error) {
    if (signal.aborted) {
      return { deleted: 0, kept: 0, skipped: true, failure: null }
    }

    return {
      deleted: 0,
      kept: 0,
      skipped: false,
      failure: createFailure('cleanFunction', error, funcArn, null),
    }
  }
}

/**
 * Create the Lambda handler with injected dependencies.
 *
 * @param {CreateHandlerOptions} options - Handler dependencies and limits.
 * @returns {JanitorHandler} Configured Lambda handler.
 */
export const createHandler = ({
  api,
  concurrency = DEFAULT_CONCURRENCY,
  deadlineMarginMs = DEADLINE_MARGIN_MS,
}) => {
  /**
   * Invoke the janitor and always resolve with a cleanup summary.
   *
   * @param {ScheduledEvent} event - EventBridge scheduled event.
   * @param {DeadlineContext} context - Lambda invocation context.
   * @returns {Promise<CleanupSummary>} Cleanup summary.
   */
  const handler = async (event, context) => {
    console.info('Lambda janitor invoked', JSON.stringify(event))

    const summary = createSummary()
    const deadline = createDeadline(context, deadlineMarginMs)

    try {
      if (deadline.signal.aborted) {
        summary.incomplete = true
      } else {
        const functions = await api.listFunctions({ signal: deadline.signal })
        summary.functions = functions.length

        const results = await mapLimit(functions, concurrency, (funcArn) =>
          cleanFunctionSafely(api, funcArn, deadline.signal),
        )

        for (const result of results) {
          summary.deleted += result.deleted
          summary.kept += result.kept

          if (result.skipped) {
            summary.skipped += 1
          }

          if (result.failure !== null) {
            summary.failed += 1
            summary.failures.push(result.failure)
          }
        }
      }
    } catch (error) {
      if (deadline.signal.aborted) {
        summary.incomplete = true
      } else {
        summary.failed += 1
        summary.failures.push(createFailure('listFunctions', error, null, null))
      }
    } finally {
      deadline.release()
    }

    if (deadline.signal.aborted) {
      summary.incomplete = true
    }

    for (const failure of summary.failures) {
      console.error(`Janitor failure: ${JSON.stringify(failure)}`)
    }

    console.info(`Janitor summary: ${JSON.stringify(summary)}`)
    return summary
  }

  return handler
}
