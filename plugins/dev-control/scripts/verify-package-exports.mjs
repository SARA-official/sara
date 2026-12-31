import assert from 'node:assert/strict'

const adapters = await import('@sara/dev-control')
const bridge = await import('@sara/dev-control/bridge')

assert.deepEqual(Object.keys(adapters).sort(), [
  'executeLocalHostCommand',
  'inventoryLocalGitWorktrees',
  'openLocalHostExecutionAuthority',
  'probeLocalHostAdapter',
])

for (const forbidden of [
  'buildAllowlistedEnvironment',
  'createInvocation',
  'executePreparedInvocation',
  'ProjectRootPolicy',
  'reviewedCommandProfile',
]) {
  assert.equal(Object.hasOwn(bridge, forbidden), false)
}

const rejectsUnexported = (pending) =>
  assert.rejects(pending, (error) => {
    assert.equal(error?.code, 'ERR_PACKAGE_PATH_NOT_EXPORTED')
    return true
  })

await rejectsUnexported(import('@sara/dev-control/adapters/src/index.js'))
await rejectsUnexported(import('@sara/dev-control/adapters/src/probe.js'))
await rejectsUnexported(import('@sara/dev-control/bridge/src/index.js'))
