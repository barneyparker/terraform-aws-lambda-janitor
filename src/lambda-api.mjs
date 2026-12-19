import {
  DeleteFunctionCommand,
  paginateListAliases,
  paginateListFunctions,
  paginateListVersionsByFunction,
} from '@aws-sdk/client-lambda'

/**
 * @typedef {import('./janitor.mjs').AliasReference} AliasReference
 * @typedef {import('./janitor.mjs').LambdaApi} LambdaApi
 * @typedef {import('./janitor.mjs').RequestOptions} RequestOptions
 * @typedef {import('@aws-sdk/client-lambda').LambdaClient} LambdaClient
 */

const LATEST_VERSION = '$LATEST'

/**
 * Create the production Lambda API adapter.
 *
 * @param {LambdaClient} client - Configured Lambda client.
 * @returns {LambdaApi} Lambda API implementation.
 */
export const createLambdaApi = (client) => ({
  /**
   * List all Lambda function ARNs in the account, following pagination.
   *
   * @param {RequestOptions} options - Request options.
   * @returns {Promise<string[]>} Lambda function ARNs.
   */
  listFunctions: async (options) => {
    /** @type {string[]} */
    const functionArns = []

    for await (const page of paginateListFunctions(
      { client },
      {},
      { abortSignal: options.signal },
    )) {
      for (const fn of page.Functions ?? []) {
        if (fn.FunctionArn !== undefined) {
          functionArns.push(fn.FunctionArn)
        }
      }
    }

    return functionArns
  },

  /**
   * List all published versions of a function except $LATEST, following pagination.
   *
   * @param {string} funcArn - Lambda function ARN.
   * @param {RequestOptions} options - Request options.
   * @returns {Promise<string[]>} Published versions.
   */
  listVersions: async (funcArn, options) => {
    /** @type {string[]} */
    const versions = []

    for await (const page of paginateListVersionsByFunction(
      { client },
      { FunctionName: funcArn },
      { abortSignal: options.signal },
    )) {
      for (const version of page.Versions ?? []) {
        if (version.Version !== undefined && version.Version !== LATEST_VERSION) {
          versions.push(version.Version)
        }
      }
    }

    return versions
  },

  /**
   * List all versions referenced by function aliases, including weighted routing.
   *
   * @param {string} funcArn - Lambda function ARN.
   * @param {RequestOptions} options - Request options.
   * @returns {Promise<AliasReference[]>} Alias references.
   */
  listAliases: async (funcArn, options) => {
    /** @type {AliasReference[]} */
    const aliases = []

    for await (const page of paginateListAliases(
      { client },
      { FunctionName: funcArn },
      { abortSignal: options.signal },
    )) {
      for (const alias of page.Aliases ?? []) {
        if (alias.Name === undefined) {
          continue
        }

        if (alias.FunctionVersion !== undefined) {
          aliases.push({ name: alias.Name, version: alias.FunctionVersion })
        }

        const weights = alias.RoutingConfig?.AdditionalVersionWeights

        if (weights !== undefined) {
          for (const version of Object.keys(weights)) {
            aliases.push({ name: alias.Name, version })
          }
        }
      }
    }

    return aliases
  },

  /**
   * Delete one published version of a function.
   *
   * @param {string} funcArn - Lambda function ARN.
   * @param {string} version - Version to delete.
   * @param {RequestOptions} options - Request options.
   * @returns {Promise<void>} Resolves when the version is deleted.
   */
  deleteVersion: async (funcArn, version, options) => {
    await client.send(
      new DeleteFunctionCommand({
        FunctionName: funcArn,
        Qualifier: version,
      }),
      { abortSignal: options.signal },
    )
  },
})
