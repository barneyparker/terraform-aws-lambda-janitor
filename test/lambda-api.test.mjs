import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { describe, it } from 'node:test'

import { LambdaClient } from '@aws-sdk/client-lambda'

import { createLambdaApi } from '../src/lambda-api.mjs'

/**
 * @typedef {import('@smithy/types').HttpRequest} HttpRequest
 * @typedef {import('@smithy/types').HttpResponse} HttpResponse
 * @typedef {import('@smithy/types').HttpHandlerOptions} HttpHandlerOptions
 */

/**
 * Response returned by the fake HTTP responder.
 *
 * @typedef {{
 *   statusCode: number,
 *   headers?: Record<string, string>,
 *   body?: string,
 * }} FakeResponse
 */

/**
 * Fake HTTP responder.
 *
 * @typedef {(request: HttpRequest, options?: HttpHandlerOptions) => Promise<FakeResponse>} Responder
 */

/**
 * Create a fake HTTP response.
 *
 * @param {FakeResponse} response - Response details.
 * @returns {HttpResponse} HTTP response compatible with the SDK transport.
 */
const createHttpResponse = (response) => {
  const body = response.body ?? ''
  return {
    statusCode: response.statusCode,
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
      ...(response.headers ?? {}),
    },
    body: Readable.from([body]),
  }
}

/**
 * Handle an SDK HTTP request with the fake responder.
 *
 * @param {Responder} respond - Fake HTTP responder.
 * @param {HttpRequest} request - SDK HTTP request.
 * @param {HttpHandlerOptions} [options] - HTTP handler options.
 * @returns {Promise<{ response: HttpResponse }>} SDK HTTP handler result.
 */
const handleRequest = async (respond, request, options) => ({
  response: createHttpResponse(await respond(request, options)),
})

/**
 * Create a Lambda client backed by a fake HTTP responder.
 *
 * @param {Responder} respond - Fake HTTP responder.
 * @returns {LambdaClient} Configured Lambda client.
 */
const createTestClient = (respond) =>
  new LambdaClient({
    region: 'eu-west-1',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    maxAttempts: 1,
    requestHandler: {
      updateHttpClientConfig: () => {},
      httpHandlerConfigs: () => ({}),
      /**
       * Forward a request to the fake responder.
       *
       * @param {HttpRequest} request - SDK HTTP request.
       * @param {HttpHandlerOptions} [options] - HTTP handler options.
       * @returns {Promise<{ response: HttpResponse }>} SDK HTTP handler result.
       */
      handle: (request, options) => handleRequest(respond, request, options),
    },
  })

describe('createLambdaApi', () => {
  it('lists all function ARNs across pages and forwards the abort signal', async () => {
    /** @type {HttpRequest[]} */
    const requests = []
    /** @type {Array<NonNullable<HttpHandlerOptions['abortSignal']>>} */
    const signals = []
    const client = createTestClient((request, options) => {
      requests.push(request)

      if (options?.abortSignal !== undefined) {
        signals.push(options.abortSignal)
      }

      const marker = request.query?.Marker

      return Promise.resolve({
        statusCode: 200,
        body: JSON.stringify(
          marker === 'page-2'
            ? { Functions: [{ FunctionArn: 'arn:function:b' }] }
            : {
                Functions: [{ FunctionArn: 'arn:function:a' }],
                NextMarker: 'page-2',
              },
        ),
      })
    })
    const api = createLambdaApi(client)
    const controller = new AbortController()

    const arns = await api.listFunctions({ signal: controller.signal })

    assert.deepEqual(arns, ['arn:function:a', 'arn:function:b'])
    assert.equal(requests.length, 2)
    assert.equal(requests[0]?.query?.Marker, undefined)
    assert.equal(requests[1]?.query?.Marker, 'page-2')
    assert.ok(signals.length > 0)
    assert.ok(signals.every((signal) => signal === controller.signal))
  })

  it('lists published versions across pages and excludes $LATEST', async () => {
    /** @type {HttpRequest[]} */
    const requests = []
    const client = createTestClient((request) => {
      requests.push(request)

      return Promise.resolve({
        statusCode: 200,
        body: JSON.stringify(
          request.query?.Marker === 'page-2'
            ? { Versions: [{ Version: '2' }] }
            : {
                Versions: [{ Version: '$LATEST' }, { Version: '1' }],
                NextMarker: 'page-2',
              },
        ),
      })
    })
    const api = createLambdaApi(client)
    const controller = new AbortController()

    const versions = await api.listVersions('arn:function:a', {
      signal: controller.signal,
    })

    assert.deepEqual(versions, ['1', '2'])
    assert.equal(requests.length, 2)
  })

  it('lists alias versions including weighted routing versions', async () => {
    const client = createTestClient(() =>
      Promise.resolve({
        statusCode: 200,
        body: JSON.stringify({
          Aliases: [
            { Name: 'live', FunctionVersion: '2' },
            {
              Name: 'canary',
              FunctionVersion: '3',
              RoutingConfig: { AdditionalVersionWeights: { 4: 0.1 } },
            },
            { FunctionVersion: '5' },
          ],
        }),
      }),
    )
    const api = createLambdaApi(client)
    const controller = new AbortController()

    const aliases = await api.listAliases('arn:function:a', {
      signal: controller.signal,
    })

    assert.deepEqual(aliases, [
      { name: 'live', version: '2' },
      { name: 'canary', version: '3' },
      { name: 'canary', version: '4' },
    ])
  })

  it('deletes a specific function version', async () => {
    /** @type {HttpRequest[]} */
    const requests = []
    const client = createTestClient((request) => {
      requests.push(request)
      return Promise.resolve({ statusCode: 204 })
    })
    const api = createLambdaApi(client)
    const controller = new AbortController()

    await api.deleteVersion('arn:function:a', '7', {
      signal: controller.signal,
    })

    assert.equal(requests.length, 1)
    assert.equal(requests[0]?.method, 'DELETE')
    assert.equal(requests[0]?.query?.Qualifier, '7')
  })
})
