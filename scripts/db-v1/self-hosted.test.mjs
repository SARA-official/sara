import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import process from 'node:process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  assertCommandRole,
  assertMutationAuthorization,
  classifyGovernedTarget,
  classifySelfHostedDatabaseState,
  parseTargetConfiguration,
  validateObservedIdentity,
} from './lib.mjs'

const environment = (overrides = {}, port = '5433') => ({
  SARA_DEPLOYMENT_MODE: 'foss',
  SARA_DB_V1_TARGET_CLASS: 'self-hosted',
  SARA_DB_V1_DATABASE_URL: `postgresql://supabase_admin:secret@127.0.0.1:${port}/postgres`,
  SARA_DB_V1_EXPECT_DATABASE: 'postgres',
  SARA_DB_V1_EXPECT_ROLE: 'supabase_admin',
  SARA_DB_V1_EXPECT_SERVER_PORT: '5432',
  ...overrides,
})
const digest = `sha256:${'c'.repeat(64)}`
const manifest = {
  packageSha256: 'a'.repeat(64),
  postgresImage: { digest, reference: 'public.ecr.aws/supabase/postgres:17.6.1.074' },
}
const observed = {
  database_name: 'postgres', database_oid: '5', role_name: 'supabase_admin', server_address: '172.18.0.2/32',
  server_port: '5432', server_version: '17.6', server_version_num: '170006', system_identifier: '7554321098765432109',
}
const container = (overrides = {}, port = '5433') => ({
  Config: { Image: `public.ecr.aws/supabase/postgres@${digest}`, Labels: {} },
  HostConfig: { PortBindings: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: port }] } },
  Id: 'd'.repeat(64),
  Name: '/my-supabase-db',
  NetworkSettings: { Networks: { bridge: { IPAddress: '172.18.0.2' } } },
  State: { Running: true },
  ...overrides,
})
const classify = (inspection) => {
  const target = parseTargetConfiguration(environment())
  return classifyGovernedTarget({
    identity: validateObservedIdentity(target, observed, manifest), inspection, manifest, target,
  })
}
const empty = {
  other_databases: 0, other_schemas: 0, sara_roles: 0, public_objects: 0, auth_users: 0,
  storage_buckets: 0, storage_objects: 0,
}

test('self-hosted refuses the hosted ports before it connects, in the parser and in the command', () => {
  for (const port of ['54322', '55322']) {
    assert.throws(() => parseTargetConfiguration(environment({}, port)), /SELF_HOSTED_TARGET_DENIED/u)
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('./cli.mjs', import.meta.url)), 'fresh'], {
      encoding: 'utf8', env: { PATH: process.env.PATH, ...environment({}, port) },
    })
    assert.equal(run.status, 1)
    assert.match(run.stderr, /SELF_HOSTED_TARGET_DENIED/u)
  }
})

test('self-hosted needs a FOSS installation and its local database', () => {
  assert.throws(() => parseTargetConfiguration(environment({ SARA_DEPLOYMENT_MODE: undefined })), /SELF_HOSTED_TARGET_DENIED/u)
  assert.throws(
    () => parseTargetConfiguration(environment({
      SARA_DB_V1_DATABASE_URL: 'postgresql://supabase_admin:secret@db.example.test:5433/postgres',
    })),
    /SELF_HOSTED_TARGET_DENIED/u
  )
})

test('self-hosted accepts the pinned local container and refuses hosted, Demo and test containers', () => {
  assert.equal(classify(container()).targetClass, 'self-hosted')
  for (const overrides of [
    { Name: '/supabase_db_web' },
    { Name: '/sara-postgres-test' },
    { Config: { ...container().Config, Labels: { 'com.docker.compose.project': 'sara-demo' } } },
    { Config: { ...container().Config, Labels: { 'com.getsara.test-db.identity': 'sara-local-postgres-test-v1' } } },
  ]) {
    assert.throws(() => classify(container(overrides)), /SELF_HOSTED_TARGET_DENIED/u)
  }
  assert.throws(
    () => classify(container({ Config: { Image: 'postgres:17', Labels: {} } })), /POSTGRES_RUNTIME_MISMATCH/u
  )
})

test('self-hosted installs only into an empty database', () => {
  const state = (overrides) => ({ epochOrigin: null, state: { ...empty, ...overrides }, tenants: 0 })
  assert.equal(classifySelfHostedDatabaseState(state({})), 'untouched')
  for (const name of Object.keys(empty)) {
    assert.throws(() => classifySelfHostedDatabaseState(state({ [name]: 1 })), new RegExp(`NOT_EMPTY.*${name}=1`, 'u'))
    assert.throws(() => classifySelfHostedDatabaseState(state({ [name]: undefined })), /STATE_UNAVAILABLE/u)
  }
})

test('an interrupted first install may continue, an installation in use may not', () => {
  const installed = { ...empty, sara_roles: 5, public_objects: 900 }
  assert.equal(classifySelfHostedDatabaseState({ epochOrigin: 'fresh', state: installed, tenants: 0 }), 'resumable')
  for (const refused of [
    { epochOrigin: 'fresh', state: installed, tenants: 1 },
    { epochOrigin: 'fresh', state: { ...installed, auth_users: 1 }, tenants: 0 },
    { epochOrigin: 'adopted', state: installed, tenants: 0 },
  ]) {
    assert.throws(() => classifySelfHostedDatabaseState(refused), /SELF_HOSTED_DATABASE_NOT_EMPTY/u)
  }
})

test('self-hosted grants nothing beyond the first schema', () => {
  const target = parseTargetConfiguration(environment())
  assert.doesNotThrow(() => assertMutationAuthorization({ command: 'fresh', environment: {}, manifest, target }))
  for (const command of ['migrate', 'adopt-v1']) {
    assert.throws(() => assertMutationAuthorization({ command, environment: {}, manifest, target }), /SELF_HOSTED_ACTION_DENIED/u)
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('./cli.mjs', import.meta.url)), command], {
      encoding: 'utf8', env: { PATH: process.env.PATH, ...environment() },
    })
    assert.match(run.stderr, /SELF_HOSTED_ACTION_DENIED/u)
  }
  assert.throws(
    () => assertCommandRole({ command: 'fresh', target: { ...target, expectedRole: 'postgres' } }), /COMMAND_ROLE_DENIED/u
  )
})
