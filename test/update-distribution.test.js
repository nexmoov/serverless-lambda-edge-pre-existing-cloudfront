'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { ListExportsCommand } = require('@aws-sdk/client-cloudformation')
const { ListVersionsByFunctionCommand } = require('@aws-sdk/client-lambda')
const Plugin = require('../dist/index.js').default

// The CloudFront fake sits inside the real client's middleware stack, so requests are still signed.
process.env.AWS_ACCESS_KEY_ID = 'test'
process.env.AWS_SECRET_ACCESS_KEY = 'test'

const FUNCTION_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:edge-prod:2'
const OLD_FUNCTION_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:edge-prod:1'
const OTHER_FUNCTION_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:other-prod:7'

function event(distributionId, pathPattern, overrides = {}) {
  return {
    preExistingCloudFront: {
      distributionId,
      eventType: 'viewer-response',
      pathPattern,
      includeBody: false,
      ...overrides
    }
  }
}

function associations(...items) {
  return { Quantity: items.length, Items: items }
}

function association(functionArn, eventType = 'viewer-response') {
  return { LambdaFunctionARN: functionArn, IncludeBody: false, EventType: eventType }
}

function cacheBehavior(pathPattern, functionArn) {
  return {
    PathPattern: pathPattern,
    LambdaFunctionAssociations: associations(association(functionArn))
  }
}

function awsError(name) {
  return Object.assign(new Error(name), { name, $metadata: { httpStatusCode: 400 } })
}

/**
 * @param distributions distribution id → `{ defaultCacheBehavior, cacheBehaviors }`
 * @param updateErrors errors thrown by successive UpdateDistribution calls before one succeeds
 */
function createPlugin({
  events,
  distributions = {},
  stage = 'prod',
  validStages,
  exports = [],
  updateErrors = []
}) {
  const serverless = {
    configSchemaHandler: { defineCustomProperties() {}, defineFunctionEvent() {} },
    getProvider: () => ({ getStage: () => stage }),
    service: {
      provider: { region: 'us-east-1', stage },
      custom: validStages ? { lambdaEdgePreExistingCloudFront: { validStages } } : {},
      getAllFunctions: () => ['edge'],
      getFunction: () => ({ name: 'edge-prod', events })
    }
  }
  const errorLogs = []
  const plugin = new Plugin(
    serverless,
    {},
    { log: { notice() {}, error: (m) => errorLogs.push(m) } }
  )

  const lambdaCalls = []
  plugin.lambdaClient.send = async (command) => {
    lambdaCalls.push(command.input.FunctionName)
    assert.ok(command instanceof ListVersionsByFunctionCommand)
    return { Versions: [{ FunctionArn: OLD_FUNCTION_ARN }, { FunctionArn: FUNCTION_ARN }] }
  }
  plugin.cloudformationClient.send = async (command) => {
    assert.ok(command instanceof ListExportsCommand)
    return { Exports: exports }
  }

  const calls = []
  const updates = []
  const pendingUpdateErrors = [...updateErrors]
  plugin.cloudfrontClient.middlewareStack.add(
    (_next, context) => async (args) => {
      calls.push(context.commandName)
      if (context.commandName === 'GetDistributionCommand') {
        const distribution = distributions[args.input.Id]
        const distributionConfig = {
          CacheBehaviors: associations(...structuredClone(distribution.cacheBehaviors ?? []))
        }
        if (distribution.defaultCacheBehavior) {
          distributionConfig.DefaultCacheBehavior = structuredClone(
            distribution.defaultCacheBehavior
          )
        }
        return {
          output: {
            $metadata: {},
            ETag: 'etag',
            Distribution: { DistributionConfig: distributionConfig }
          },
          response: {}
        }
      }
      assert.equal(context.commandName, 'UpdateDistributionCommand')
      const error = pendingUpdateErrors.shift()
      if (error) {
        throw error
      }
      updates.push(structuredClone(args.input))
      return { output: { $metadata: {} }, response: {} }
    },
    { step: 'deserialize', priority: 'high' }
  )
  return { plugin, calls, lambdaCalls, updates, errorLogs }
}

test('skips the update when every association already points at the latest version', async () => {
  const { plugin, updates } = createPlugin({
    events: [event('DIST1', '/v1*'), event('DIST1', '/v2*')],
    distributions: {
      DIST1: {
        cacheBehaviors: [cacheBehavior('/v1*', FUNCTION_ARN), cacheBehavior('/v2*', FUNCTION_ARN)]
      }
    }
  })

  await plugin.setupLambdaEdgePreExistingCloudFront()

  assert.deepEqual(updates, [])
})

test('sends one update per distribution with all of its associations', async () => {
  const { plugin, updates } = createPlugin({
    events: [event('DIST1', '/v1*'), event('DIST1', '/v2*'), event('DIST2', '/v3*')],
    distributions: {
      DIST1: {
        cacheBehaviors: [
          cacheBehavior('/v1*', OLD_FUNCTION_ARN),
          cacheBehavior('/v2*', OLD_FUNCTION_ARN)
        ]
      },
      DIST2: { cacheBehaviors: [cacheBehavior('/v3*', OLD_FUNCTION_ARN)] }
    }
  })

  await plugin.setupLambdaEdgePreExistingCloudFront()

  assert.deepEqual(
    updates.map((update) => ({
      Id: update.Id,
      arns: update.DistributionConfig.CacheBehaviors.Items.map(
        (behavior) => behavior.LambdaFunctionAssociations.Items[0].LambdaFunctionARN
      )
    })),
    [
      { Id: 'DIST1', arns: [FUNCTION_ARN, FUNCTION_ARN] },
      { Id: 'DIST2', arns: [FUNCTION_ARN] }
    ]
  )
})

test('updates when only an earlier cache behavior of the distribution changed', async () => {
  const { plugin, updates } = createPlugin({
    events: [event('DIST1', '/v1*'), event('DIST1', '/v2*')],
    distributions: {
      DIST1: {
        cacheBehaviors: [
          cacheBehavior('/v1*', OLD_FUNCTION_ARN),
          cacheBehavior('/v2*', FUNCTION_ARN)
        ]
      }
    }
  })

  await plugin.setupLambdaEdgePreExistingCloudFront()

  assert.deepEqual(
    updates.map((update) => update.Id),
    ['DIST1']
  )
})

test('updates when only includeBody changed', async () => {
  const { plugin, updates } = createPlugin({
    events: [event('DIST1', '/v1*', { includeBody: true })],
    distributions: { DIST1: { cacheBehaviors: [cacheBehavior('/v1*', FUNCTION_ARN)] } }
  })

  await plugin.setupLambdaEdgePreExistingCloudFront()

  assert.deepEqual(
    updates[0].DistributionConfig.CacheBehaviors.Items[0].LambdaFunctionAssociations.Items,
    [{ LambdaFunctionARN: FUNCTION_ARN, IncludeBody: true, EventType: 'viewer-response' }]
  )
})

test('makes no AWS call for an event pinned to another stage', async () => {
  const { plugin, calls, lambdaCalls } = createPlugin({
    events: [event('DIST1', '/v1*', { stage: 'dev' })],
    distributions: { DIST1: { cacheBehaviors: [cacheBehavior('/v1*', OLD_FUNCTION_ARN)] } }
  })

  await plugin.setupLambdaEdgePreExistingCloudFront()

  assert.deepEqual({ calls, lambdaCalls }, { calls: [], lambdaCalls: [] })
})

test('updates for an event pinned to the current stage', async () => {
  const { plugin, updates } = createPlugin({
    events: [event('DIST1', '/v1*', { stage: 'prod' })],
    distributions: { DIST1: { cacheBehaviors: [cacheBehavior('/v1*', OLD_FUNCTION_ARN)] } }
  })

  await plugin.setupLambdaEdgePreExistingCloudFront()

  assert.deepEqual(
    updates.map((update) => update.Id),
    ['DIST1']
  )
})

test('makes no CloudFront call when validStages excludes the current stage', async () => {
  const { plugin, calls } = createPlugin({
    events: [event('DIST1', '/v1*')],
    distributions: { DIST1: { cacheBehaviors: [cacheBehavior('/v1*', OLD_FUNCTION_ARN)] } },
    validStages: ['staging']
  })

  await plugin.setupLambdaEdgePreExistingCloudFront()

  assert.deepEqual(calls, [])
})

test('updates the distribution named by a CloudFormation export', async () => {
  const { plugin, updates } = createPlugin({
    events: [event({ 'Fn::ImportValue': 'edge-distribution-id' }, '/v1*')],
    distributions: { DIST1: { cacheBehaviors: [cacheBehavior('/v1*', OLD_FUNCTION_ARN)] } },
    exports: [
      { Name: 'unrelated', Value: 'DIST9' },
      { Name: 'edge-distribution-id', Value: 'DIST1' }
    ]
  })

  await plugin.setupLambdaEdgePreExistingCloudFront()

  assert.deepEqual(
    updates.map((update) => update.Id),
    ['DIST1']
  )
})

test('skips the default cache behavior when it already points at the latest version', async () => {
  const { plugin, updates } = createPlugin({
    events: [event('DIST1', '*')],
    distributions: {
      DIST1: {
        defaultCacheBehavior: {
          LambdaFunctionAssociations: associations(association(FUNCTION_ARN))
        }
      }
    }
  })

  await plugin.setupLambdaEdgePreExistingCloudFront()

  assert.deepEqual(updates, [])
})

test('updates the default cache behavior for pathPattern "*"', async () => {
  const { plugin, updates } = createPlugin({
    events: [event('DIST1', '*')],
    distributions: {
      DIST1: {
        defaultCacheBehavior: {
          LambdaFunctionAssociations: associations(association(OLD_FUNCTION_ARN))
        }
      }
    }
  })

  await plugin.setupLambdaEdgePreExistingCloudFront()

  assert.deepEqual(
    updates[0].DistributionConfig.DefaultCacheBehavior.LambdaFunctionAssociations,
    associations(association(FUNCTION_ARN))
  )
})

test('updates the default cache behavior when only an earlier "*" association changed', async () => {
  const { plugin, updates } = createPlugin({
    events: [event('DIST1', '*'), event('DIST1', '*', { eventType: 'origin-request' })],
    distributions: {
      DIST1: {
        defaultCacheBehavior: {
          LambdaFunctionAssociations: associations(
            association(OLD_FUNCTION_ARN),
            association(FUNCTION_ARN, 'origin-request')
          )
        }
      }
    }
  })

  await plugin.setupLambdaEdgePreExistingCloudFront()

  assert.deepEqual(
    updates.map(
      (update) => update.DistributionConfig.DefaultCacheBehavior.LambdaFunctionAssociations
    ),
    [associations(association(FUNCTION_ARN, 'origin-request'), association(FUNCTION_ARN))]
  )
})

test('adds a new event type and keeps the associations of other event types', async () => {
  const { plugin, updates } = createPlugin({
    events: [event('DIST1', '/v1*')],
    distributions: {
      DIST1: {
        cacheBehaviors: [
          {
            PathPattern: '/v1*',
            LambdaFunctionAssociations: associations(
              association(OTHER_FUNCTION_ARN, 'origin-request')
            )
          }
        ]
      }
    }
  })

  await plugin.setupLambdaEdgePreExistingCloudFront()

  assert.deepEqual(
    updates[0].DistributionConfig.CacheBehaviors.Items[0].LambdaFunctionAssociations,
    associations(association(OTHER_FUNCTION_ARN, 'origin-request'), association(FUNCTION_ARN))
  )
})

test('adds an association to a cache behavior that has none', async () => {
  const { plugin, updates } = createPlugin({
    events: [event('DIST1', '/v1*')],
    distributions: {
      DIST1: {
        cacheBehaviors: [{ PathPattern: '/v1*', LambdaFunctionAssociations: { Quantity: 0 } }]
      }
    }
  })

  await plugin.setupLambdaEdgePreExistingCloudFront()

  assert.deepEqual(
    updates[0].DistributionConfig.CacheBehaviors.Items[0].LambdaFunctionAssociations,
    associations(association(FUNCTION_ARN))
  )
})

test('retries the update with the same associations after PreconditionFailed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { plugin, calls, updates, errorLogs } = createPlugin({
    events: [event('DIST1', '/v1*')],
    distributions: { DIST1: { cacheBehaviors: [cacheBehavior('/v1*', OLD_FUNCTION_ARN)] } },
    updateErrors: [awsError('PreconditionFailed')]
  })

  const setup = plugin.setupLambdaEdgePreExistingCloudFront()
  for (let i = 0; errorLogs.length === 0 && i < 100; i++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  t.mock.timers.tick(5000)
  await setup

  assert.deepEqual(calls, [
    'GetDistributionCommand',
    'UpdateDistributionCommand',
    'GetDistributionCommand',
    'UpdateDistributionCommand'
  ])
  assert.deepEqual(
    updates[0].DistributionConfig.CacheBehaviors.Items[0].LambdaFunctionAssociations,
    associations(association(FUNCTION_ARN))
  )
})

// Three throttles exhaust the SDK default of 3 attempts, so this passes only with the raised limit.
test('retries a throttled update until CloudFront accepts it', async () => {
  const { plugin, calls, updates } = createPlugin({
    events: [event('DIST1', '/v1*')],
    distributions: { DIST1: { cacheBehaviors: [cacheBehavior('/v1*', OLD_FUNCTION_ARN)] } },
    updateErrors: [awsError('Throttling'), awsError('Throttling'), awsError('Throttling')]
  })

  await plugin.setupLambdaEdgePreExistingCloudFront()

  assert.deepEqual(calls, [
    'GetDistributionCommand',
    'UpdateDistributionCommand',
    'UpdateDistributionCommand',
    'UpdateDistributionCommand',
    'UpdateDistributionCommand'
  ])
  assert.deepEqual(
    updates.map((update) => update.Id),
    ['DIST1']
  )
})
