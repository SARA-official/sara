import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  chownSync,
  linkSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  buildInstallationStorageProvisioningSql,
  buildInstallationStorageRollbackSql,
} from './plugin-installation-storage-template.mjs'
import {
  DECLARATION_SCHEMA,
  DECLARATION_TARGET_KEYS,
  RunnerRefusal,
  assertDirectAdministrator,
  checkProvisionPreconditions,
  checkRollbackPreconditions,
  declarationDraft,
  main,
  normalizeIdentity,
  parseCommandLine,
  readIdentity,
  readConnectionFile,
  readDeclarationFile,
  redact,
  renderPlan,
  run,
  sha256,
  transactionBody,
  validateDeclaration,
} from './plugin-installation-storage-runner.mjs'

const RUNNER = fileURLToPath(new URL('./plugin-installation-storage-runner.mjs', import.meta.url))
const INSTALLATION_ID = '5b1c3f2e-8a4d-4c6b-9e2f-0a1b2c3d4e5f'
const OTHER_INSTALLATION_ID = '6b1c3f2e-8a4d-4c6b-9e2f-0a1b2c3d4e5f'
const TENANT_ID = '11111111-2222-4333-8444-555555555555'
const OTHER_TENANT_ID = '22222222-2222-4333-8444-555555555555'
const SCHEMA = 'plugin_i_f708eedeca9b30b49160'
const ROLE = 'plugin_r_f708eedeca9b30b49160'
const OWNER = 'plugin_o_f708eedeca9b30b49160'
const NOW = new Date('2026-09-28T12:00:00.000Z')
const UID = process.getuid()
// A fixture credential for a database that does not exist; it only proves redaction.
const FIXTURE_URL = 'postgresql://supabase_admin:fixture-not-a-secret@127.0.0.1:1/postgres'

const IDENTITY_ROW = {
  database_name: 'postgres',
  session_user_name: 'supabase_admin',
  current_user_name: 'supabase_admin',
  current_user_superuser: true,
  database_oid: '5',
  server_address: '172.19.0.2/32',
  server_port: '5432',
  system_identifier: '7600459521903054891',
  server_version_num: '170004',
}
const IDENTITY = normalizeIdentity(IDENTITY_ROW)

const planFor = (operation = 'provision') =>
  renderPlan({ operation, installationId: INSTALLATION_ID, tenantId: TENANT_ID })

const validDeclaration = (operation = 'provision') => ({
  ...declarationDraft(planFor(operation), IDENTITY),
  issued_at: '2026-09-28T11:00:00.000Z',
  expires_at: '2026-09-28T13:00:00.000Z',
  approver: 'dev-master',
})

const refusedWith = (code) => (error) => {
  assert.ok(error instanceof RunnerRefusal, `expected RunnerRefusal, got ${error}`)
  assert.equal(error.code, code, error.message)
  return true
}

const workspace = () => mkdtempSync(join(tmpdir(), 'plugin-storage-runner-'))

const writeFile = (directory, name, content, mode) => {
  const path = join(directory, name)
  writeFileSync(path, content)
  chmodSync(path, mode)
  return path
}

// --- plan ----------------------------------------------------------------------------------------

test('plan rendering is deterministic and digests the exact template text', () => {
  const first = planFor('provision')
  const second = planFor('provision')
  assert.equal(first.sql, second.sql)
  assert.equal(first.sqlSha256, second.sqlSha256)
  assert.equal(
    first.sql,
    buildInstallationStorageProvisioningSql({
      installationId: INSTALLATION_ID,
      tenantId: TENANT_ID,
    })
  )
  assert.equal(first.sqlSha256, sha256(first.sql))
  assert.deepEqual(first.names, { schemaName: SCHEMA, roleName: ROLE, ownerRoleName: OWNER })

  const rollback = planFor('rollback')
  assert.equal(
    rollback.sql,
    buildInstallationStorageRollbackSql({ installationId: INSTALLATION_ID })
  )
  assert.notEqual(rollback.sqlSha256, first.sqlSha256)
  // Negative pole: another tenant renders another provisioning digest.
  const otherTenant = renderPlan({
    operation: 'provision',
    installationId: INSTALLATION_ID,
    tenantId: OTHER_TENANT_ID,
  })
  assert.notEqual(otherTenant.sqlSha256, first.sqlSha256)
})

test('plan refuses malformed ids and unknown operations', () => {
  assert.throws(
    () => renderPlan({ operation: 'drop', installationId: INSTALLATION_ID, tenantId: TENANT_ID }),
    refusedWith('INVALID_OPERATION')
  )
  assert.throws(
    () =>
      renderPlan({
        operation: 'provision',
        installationId: INSTALLATION_ID.toUpperCase(),
        tenantId: TENANT_ID,
      }),
    refusedWith('INVALID_INSTALLATION_ID')
  )
  assert.throws(
    () => renderPlan({ operation: 'provision', installationId: INSTALLATION_ID, tenantId: 'x' }),
    refusedWith('INVALID_TENANT_ID')
  )
})

test('plan --sql-only prints exactly the digested bytes, twice identically, with no DB contact', () => {
  const args = [
    RUNNER,
    'plan',
    '--operation',
    'provision',
    '--installation-id',
    INSTALLATION_ID,
    '--tenant-id',
    TENANT_ID,
  ]
  const env = { PATH: process.env.PATH }
  const first = execFileSync(process.execPath, [...args, '--sql-only'], { encoding: 'utf8', env })
  const second = execFileSync(process.execPath, [...args, '--sql-only'], { encoding: 'utf8', env })
  assert.equal(first, second)
  const json = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8', env }))
  assert.equal(json.sql_sha256, sha256(first))
  assert.equal(json.sql, first)
  assert.equal(json.names.owner_role, OWNER)
})

test('transactionBody strips exactly the outer BEGIN and COMMIT and refuses any other shape', () => {
  const plan = planFor('provision')
  const body = transactionBody(plan.sql)
  assert.equal(`BEGIN;\n${body}COMMIT;\n`, plan.sql)
  assert.match(body, /\$plugin_installation_storage_preflight\$/u)
  assert.doesNotMatch(body, /^COMMIT;$/mu)
  assert.throws(() => transactionBody(body), refusedWith('TEMPLATE_SHAPE'))
  assert.throws(() => transactionBody(`${plan.sql}SELECT 1;\n`), refusedWith('TEMPLATE_SHAPE'))
})

// --- command line --------------------------------------------------------------------------------

test('command line: mutating subcommands default to dry-run; --apply requires a declaration', () => {
  const base = ['--installation-id', INSTALLATION_ID, '--tenant-id', TENANT_ID]
  const dry = parseCommandLine(['provision', ...base, '--connection-file', '/c'])
  assert.equal(dry.apply, false)
  assert.throws(
    () => parseCommandLine(['provision', ...base, '--connection-file', '/c', '--apply']),
    refusedWith('DECLARATION_REQUIRED')
  )
  assert.throws(
    () => parseCommandLine(['rollback', ...base, '--connection-file', '/c', '--apply']),
    refusedWith('DECLARATION_REQUIRED')
  )
  const applied = parseCommandLine([
    'rollback',
    ...base,
    '--connection-file',
    '/c',
    '--declaration',
    '/d',
    '--apply',
  ])
  assert.equal(applied.apply, true)
  assert.equal(applied.operation, 'rollback')
})

test('command line: refuses connection strings, unknown options, and DB options on plan', () => {
  const base = ['--installation-id', INSTALLATION_ID, '--tenant-id', TENANT_ID]
  assert.throws(
    () => parseCommandLine(['verify', ...base, '--connection-file', FIXTURE_URL]),
    refusedWith('USAGE')
  )
  assert.throws(
    () => parseCommandLine(['verify', ...base, '--connection-string', 'x']),
    refusedWith('USAGE')
  )
  assert.throws(() => parseCommandLine(['verify', ...base]), refusedWith('USAGE'))
  assert.throws(
    () => parseCommandLine(['verify', ...base, '--connection-file', '/c', '--apply']),
    refusedWith('USAGE')
  )
  assert.throws(
    () =>
      parseCommandLine(['plan', '--operation', 'provision', ...base, '--connection-file', '/c']),
    refusedWith('USAGE')
  )
  assert.throws(() => parseCommandLine(['drop', ...base]), refusedWith('USAGE'))
  assert.throws(
    () => parseCommandLine(['provision', ...base, '--connection-file', '/c', 'extra']),
    refusedWith('USAGE')
  )
})

test('refusal without --apply: a dry run never executes a statement beyond reads', async () => {
  const directory = workspace()
  try {
    const connection = writeFile(directory, 'connection', `${FIXTURE_URL}\n`, 0o600)
    const queries = []
    const client = {
      connect: async () => undefined,
      end: async () => undefined,
      query: async (sql) => {
        queries.push(sql)
        if (sql.includes('session_user_name')) return { rowCount: 1, rows: [IDENTITY_ROW] }
        if (sql.includes('occupied_roles')) {
          return {
            rowCount: 1,
            rows: [
              {
                installation: {
                  tenant_id: TENANT_ID,
                  storage_schema: SCHEMA,
                  storage_role: ROLE,
                  state: 'installed',
                },
                occupied_roles: [],
                occupied_schemas: [],
                broker_present: true,
              },
            ],
          }
        }
        if (sql.startsWith('WITH target AS')) {
          return {
            rowCount: 1,
            rows: [
              {
                installation_id: INSTALLATION_ID,
                schema_name: SCHEMA,
                role_name: ROLE,
                owner_role_name: OWNER,
                control_plane_row_present: true,
                bound_tenant_id: TENANT_ID,
                bound_storage_schema: SCHEMA,
                bound_storage_role: ROLE,
                schema_exists: false,
                schema_owner: null,
                schema_acl: [],
                default_acl: [],
                schema_objects: [],
                relations: [],
                external_references: [],
                external_dependents: [],
                runtime_role: { exists: false },
                owner_role: { exists: false },
              },
            ],
          }
        }
        return { rowCount: 0, rows: [] }
      },
    }
    const result = await run(
      [
        'provision',
        '--installation-id',
        INSTALLATION_ID,
        '--tenant-id',
        TENANT_ID,
        '--connection-file',
        connection,
      ],
      { now: () => NOW, expectedUid: UID, createClient: () => client }
    )
    assert.equal(result.exitCode, 0)
    assert.equal(result.output.mode, 'dry-run')
    assert.equal(result.output.before.status, 'not_provisioned')
    assert.equal(result.output.declaration_draft.sql_sha256, planFor('provision').sqlSha256)
    assert.equal(result.output.declaration_draft.approver, null)
    for (const sql of queries) {
      assert.doesNotMatch(sql, /CREATE ROLE|CREATE SCHEMA|DROP |GRANT |REVOKE /u)
    }
    assert.ok(queries.some((sql) => /READ ONLY/u.test(sql)))
    assert.doesNotMatch(JSON.stringify(result.output), /fixture-not-a-secret/u)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

// --- protected files -----------------------------------------------------------------------------

test('connection file: accepts 0600 and 0400 root-owned single-link files; refuses the rest', () => {
  const directory = workspace()
  try {
    const good = writeFile(directory, 'good', `${FIXTURE_URL}\n`, 0o600)
    assert.equal(readConnectionFile(good, { expectedUid: UID }), FIXTURE_URL)
    const readOnly = writeFile(directory, 'readonly', FIXTURE_URL, 0o400)
    assert.equal(readConnectionFile(readOnly, { expectedUid: UID }), FIXTURE_URL)

    for (const mode of [0o640, 0o644, 0o604, 0o700, 0o660, 0o1600]) {
      const path = writeFile(directory, `mode-${mode.toString(8)}`, FIXTURE_URL, mode)
      assert.throws(() => readConnectionFile(path, { expectedUid: UID }), refusedWith('FILE_MODE'))
    }
    assert.throws(
      () => readConnectionFile(good, { expectedUid: UID + 1 }),
      refusedWith('FILE_OWNER')
    )
    if (UID === 0) {
      const foreign = writeFile(directory, 'foreign', FIXTURE_URL, 0o600)
      chownSync(foreign, 65534, 65534)
      assert.throws(() => readConnectionFile(foreign), refusedWith('FILE_OWNER'))
    }
    const link = join(directory, 'link')
    symlinkSync(good, link)
    assert.throws(() => readConnectionFile(link, { expectedUid: UID }), refusedWith('FILE_SYMLINK'))
    const hard = join(directory, 'hard')
    linkSync(good, hard)
    assert.throws(() => readConnectionFile(hard, { expectedUid: UID }), refusedWith('FILE_LINKED'))
    rmSync(hard)
    assert.throws(
      () => readConnectionFile(directory, { expectedUid: UID }),
      refusedWith('FILE_NOT_REGULAR')
    )
    assert.throws(
      () => readConnectionFile(join(directory, 'absent'), { expectedUid: UID }),
      refusedWith('FILE_UNREADABLE')
    )
    assert.throws(
      () => readConnectionFile('relative/path', { expectedUid: UID }),
      refusedWith('FILE_PATH_INVALID')
    )
    const empty = writeFile(directory, 'empty', '', 0o600)
    assert.throws(() => readConnectionFile(empty, { expectedUid: UID }), refusedWith('FILE_SIZE'))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('connection file: refuses a non-postgres URL, another role, or more than one line', () => {
  const directory = workspace()
  try {
    const cases = [
      ['two-lines', `${FIXTURE_URL}\n${FIXTURE_URL}\n`, 'CONNECTION_FILE_INVALID'],
      ['padded', ` ${FIXTURE_URL}`, 'CONNECTION_FILE_INVALID'],
      ['http', 'http://supabase_admin:x@127.0.0.1/postgres', 'CONNECTION_FILE_INVALID'],
      ['garbage', 'not a url', 'CONNECTION_FILE_INVALID'],
      ['role', 'postgresql://sara_app:x@127.0.0.1:1/postgres', 'CONNECTION_ROLE'],
      ['postgres', 'postgresql://postgres:x@127.0.0.1:1/postgres', 'CONNECTION_ROLE'],
    ]
    for (const [name, content, code] of cases) {
      const path = writeFile(directory, name, content, 0o600)
      assert.throws(() => readConnectionFile(path, { expectedUid: UID }), refusedWith(code))
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('declaration file: must be root-owned, not group/world-writable, valid JSON', () => {
  const directory = workspace()
  try {
    const body = JSON.stringify(validDeclaration())
    for (const mode of [0o400, 0o444, 0o600, 0o644]) {
      const path = writeFile(directory, `ok-${mode.toString(8)}`, body, mode)
      assert.equal(readDeclarationFile(path, { expectedUid: UID }).approver, 'dev-master')
    }
    for (const mode of [0o664, 0o646, 0o666]) {
      const path = writeFile(directory, `bad-${mode.toString(8)}`, body, mode)
      assert.throws(() => readDeclarationFile(path, { expectedUid: UID }), refusedWith('FILE_MODE'))
    }
    const broken = writeFile(directory, 'broken', '{', 0o600)
    assert.throws(
      () => readDeclarationFile(broken, { expectedUid: UID }),
      refusedWith('DECLARATION_INVALID')
    )
    assert.throws(
      () => readDeclarationFile(join(directory, 'ok-600'), { expectedUid: UID + 1 }),
      refusedWith('FILE_OWNER')
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

// --- declaration ---------------------------------------------------------------------------------

test('declaration: the composed draft plus approver and window is accepted', () => {
  const result = validateDeclaration(validDeclaration(), {
    plan: planFor('provision'),
    identity: IDENTITY,
    now: NOW,
  })
  assert.equal(result.approver, 'dev-master')
  assert.match(result.sha256, /^[0-9a-f]{64}$/u)
  validateDeclaration(validDeclaration('rollback'), {
    plan: planFor('rollback'),
    identity: IDENTITY,
    now: NOW,
  })
})

test('declaration: every single field mismatch is refused', () => {
  const plan = planFor('provision')
  const rollbackPlan = planFor('rollback')
  const mutations = [
    ['schema', (d) => (d.schema = 'sara.other.v1')],
    ['template', (d) => (d.template = 'sara.plugin-installation-storage-template.v1')],
    ['operation', (d) => (d.operation = 'rollback')],
    ['operation', (d) => (d.operation = 'drop')],
    ['installation_id', (d) => (d.installation_id = OTHER_INSTALLATION_ID)],
    ['tenant_id', (d) => (d.tenant_id = OTHER_TENANT_ID)],
    ['sql_sha256', (d) => (d.sql_sha256 = rollbackPlan.sqlSha256)],
    ['sql_sha256', (d) => (d.sql_sha256 = 'A'.repeat(64))],
    ['approver', (d) => (d.approver = '')],
    ['approver', (d) => (d.approver = null)],
    ['target.system_identifier', (d) => (d.target.system_identifier = '7600459521903054890')],
    ['target.database_oid', (d) => (d.target.database_oid = '16384')],
    ['target.server_address', (d) => (d.target.server_address = '172.19.0.3/32')],
    ['target.server_port', (d) => (d.target.server_port = '5433')],
    ['target.database', (d) => (d.target.database = 'sara')],
    ['target.role', (d) => (d.target.role = 'postgres')],
  ]
  for (const [field, mutate] of mutations) {
    const declaration = structuredClone(validDeclaration())
    mutate(declaration)
    assert.throws(
      () => validateDeclaration(declaration, { plan, identity: IDENTITY, now: NOW }),
      (error) => {
        assert.ok(error instanceof RunnerRefusal)
        assert.equal(error.code, 'DECLARATION_MISMATCH', `${field}: ${error.message}`)
        assert.match(error.message, new RegExp(field.replace('.', '\\.'), 'u'))
        return true
      },
      `mismatched ${field} must be refused`
    )
  }
})

test('declaration: measured identity differs -> refused per field, even with a valid document', () => {
  const plan = planFor('provision')
  const cases = [
    ['system_identifier', 'target.system_identifier'],
    ['database_oid', 'target.database_oid'],
    ['server_address', 'target.server_address'],
    ['server_port', 'target.server_port'],
    ['database_name', 'target.database'],
  ]
  for (const [column, field] of cases) {
    const row = { ...IDENTITY_ROW }
    row[column] = column === 'server_address' ? '10.0.0.9/32' : `${row[column]}9`
    assert.throws(
      () =>
        validateDeclaration(validDeclaration(), {
          plan,
          identity: normalizeIdentity(row),
          now: NOW,
        }),
      (error) => error.code === 'DECLARATION_MISMATCH' && error.message.includes(field),
      field
    )
  }
})

test('declaration: shape, address width, and time window are enforced', () => {
  const plan = planFor('provision')
  const check = (mutate, code) => {
    const declaration = structuredClone(validDeclaration())
    mutate(declaration)
    assert.throws(
      () => validateDeclaration(declaration, { plan, identity: IDENTITY, now: NOW }),
      refusedWith(code)
    )
  }
  check((d) => (d.extra = true), 'DECLARATION_INVALID')
  check((d) => delete d.approver, 'DECLARATION_INVALID')
  check((d) => (d.target.extra = '1'), 'DECLARATION_INVALID')
  check((d) => delete d.target.server_port, 'DECLARATION_INVALID')
  check((d) => (d.target.server_address = '172.19.0.0/16'), 'DECLARATION_INVALID')
  check((d) => (d.target.server_address = '172.19.0.2'), 'DECLARATION_INVALID')
  check((d) => (d.expires_at = '2026-09-28T11:59:59.000Z'), 'DECLARATION_EXPIRED')
  check((d) => (d.expires_at = '2026-09-28T12:00:00.000Z'), 'DECLARATION_EXPIRED')
  check((d) => (d.issued_at = '2026-09-28T12:30:00.000Z'), 'DECLARATION_WINDOW')
  check((d) => (d.expires_at = '2026-09-29T11:00:00.001Z'), 'DECLARATION_WINDOW')
  check((d) => (d.expires_at = d.issued_at), 'DECLARATION_WINDOW')
  check((d) => (d.expires_at = '2026-09-28 13:00:00'), 'DECLARATION_INVALID')
  check((d) => (d.issued_at = null), 'DECLARATION_INVALID')
  assert.throws(
    () => validateDeclaration([], { plan, identity: IDENTITY, now: NOW }),
    refusedWith('DECLARATION_INVALID')
  )
})

test('declaration for verify binds target, installation and tenant but not the SQL digest', () => {
  const declaration = validDeclaration('rollback')
  validateDeclaration(declaration, {
    plan: planFor('provision'),
    identity: IDENTITY,
    now: NOW,
    requireOperation: false,
  })
  declaration.tenant_id = OTHER_TENANT_ID
  assert.throws(
    () =>
      validateDeclaration(declaration, {
        plan: planFor('provision'),
        identity: IDENTITY,
        now: NOW,
        requireOperation: false,
      }),
    refusedWith('DECLARATION_MISMATCH')
  )
})

// --- session and preconditions -------------------------------------------------------------------

test('session: only a direct supabase_admin superuser session is accepted', () => {
  assertDirectAdministrator(IDENTITY)
  const variants = [
    { session_user_name: 'postgres' },
    { current_user_name: 'sara_app' },
    { session_user_name: 'sara_migration_executor', current_user_name: 'supabase_admin' },
    { current_user_superuser: false },
  ]
  for (const variant of variants) {
    assert.throws(
      () => assertDirectAdministrator(normalizeIdentity({ ...IDENTITY_ROW, ...variant })),
      refusedWith('SESSION_ROLE')
    )
  }
  assert.throws(
    () => assertDirectAdministrator(normalizeIdentity({ ...IDENTITY_ROW, database_oid: '' })),
    refusedWith('TARGET_IDENTITY_INVALID')
  )
})

const readyFacts = () => ({
  installation: {
    tenant_id: TENANT_ID,
    storage_schema: SCHEMA,
    storage_role: ROLE,
    state: 'installed',
  },
  occupied_roles: [],
  occupied_schemas: [],
  broker_present: true,
})

test('provision preconditions: both poles', () => {
  const plan = planFor('provision')
  checkProvisionPreconditions(plan, readyFacts())
  const cases = [
    [(f) => (f.installation = null), 'INSTALLATION_MISSING'],
    [(f) => (f.installation.tenant_id = OTHER_TENANT_ID), 'INSTALLATION_TENANT'],
    [(f) => (f.installation.storage_schema = 'plugin_i_000'), 'INSTALLATION_BINDING'],
    [(f) => (f.installation.storage_role = 'plugin_r_000'), 'INSTALLATION_BINDING'],
    [(f) => (f.installation.state = 'uninstall_pending'), 'INSTALLATION_STATE'],
    [(f) => (f.installation.state = 'uninstalled'), 'INSTALLATION_STATE'],
    [(f) => (f.occupied_roles = [ROLE]), 'NAMES_OCCUPIED'],
    [(f) => (f.occupied_roles = [OWNER]), 'NAMES_OCCUPIED'],
    [(f) => (f.occupied_schemas = [SCHEMA]), 'NAMES_OCCUPIED'],
    [(f) => (f.broker_present = false), 'BROKER_MISSING'],
  ]
  for (const [mutate, code] of cases) {
    const facts = readyFacts()
    mutate(facts)
    assert.throws(() => checkProvisionPreconditions(plan, facts), refusedWith(code))
  }
})

test('rollback preconditions: only an ok, empty, bound installation', () => {
  const plan = planFor('rollback')
  const ok = { ok: true, status: 'ok', populated: false, violations: [] }
  checkRollbackPreconditions(plan, readyFacts(), ok)
  assert.throws(
    () => checkRollbackPreconditions(plan, readyFacts(), { ...ok, populated: true }),
    refusedWith('STORAGE_POPULATED')
  )
  assert.throws(
    () => checkRollbackPreconditions(plan, readyFacts(), { ...ok, ok: false, status: 'violation' }),
    refusedWith('STORAGE_NOT_TEMPLATE')
  )
  assert.throws(
    () =>
      checkRollbackPreconditions(plan, readyFacts(), {
        ...ok,
        ok: false,
        status: 'not_provisioned',
      }),
    refusedWith('STORAGE_NOT_TEMPLATE')
  )
  const foreign = readyFacts()
  foreign.installation.tenant_id = OTHER_TENANT_ID
  assert.throws(
    () => checkRollbackPreconditions(plan, foreign, ok),
    refusedWith('INSTALLATION_TENANT')
  )
})

// --- output hygiene ------------------------------------------------------------------------------

test('redaction removes the connection string and its password from any message', () => {
  const message = `connect failed for ${FIXTURE_URL} (password fixture-not-a-secret)`
  const text = redact(message, FIXTURE_URL)
  assert.doesNotMatch(text, /fixture-not-a-secret/u)
  assert.doesNotMatch(text, /postgresql:\/\//u)
  assert.doesNotMatch(redact('see postgres://a:b@h/d', null), /a:b@/u)
})

test('main: a failing connection prints a redacted refusal and exits non-zero', async () => {
  const directory = workspace()
  try {
    const connection = writeFile(directory, 'connection', FIXTURE_URL, 0o600)
    let stdout = ''
    let stderr = ''
    const exitCode = await main(
      [
        'verify',
        '--installation-id',
        INSTALLATION_ID,
        '--tenant-id',
        TENANT_ID,
        '--connection-file',
        connection,
      ],
      {
        stdout: { write: (text) => (stdout += text) },
        stderr: { write: (text) => (stderr += text) },
        expectedUid: UID,
        createClient: (value) => ({
          connect: async () => {
            throw new Error(`could not connect to ${value}`)
          },
          end: async () => undefined,
        }),
      }
    )
    assert.equal(exitCode, 1)
    assert.equal(stdout, '')
    assert.doesNotMatch(stderr, /fixture-not-a-secret|postgresql:\/\//u)
    assert.match(stderr, /\[connection\]/u)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('main: usage errors exit 2; --apply without a declaration never opens the connection file', async () => {
  let opened = false
  const io = {
    stdout: { write: () => undefined },
    stderr: { write: () => undefined },
    createClient: () => {
      opened = true
      throw new Error('must not connect')
    },
  }
  assert.equal(await main(['nonsense'], io), 2)
  assert.equal(
    await main(
      [
        'provision',
        '--installation-id',
        INSTALLATION_ID,
        '--tenant-id',
        TENANT_ID,
        '--connection-file',
        '/nonexistent/connection',
        '--apply',
      ],
      io
    ),
    1
  )
  assert.equal(opened, false)
})

test('declaration target keys are the documented interlock set', () => {
  assert.deepEqual([...DECLARATION_TARGET_KEYS].sort(), [
    'database',
    'database_oid',
    'role',
    'server_address',
    'server_port',
    'system_identifier',
  ])
  assert.equal(DECLARATION_SCHEMA, 'sara.plugin-installation-storage-authorization.v1')
})

test('readIdentity refuses a non-administrator session before touching pg_control_system', async () => {
  const queries = []
  const client = (row) => ({
    query: async (sql) => {
      queries.push(sql)
      return { rowCount: 1, rows: [row] }
    },
  })
  await assert.rejects(
    () => readIdentity(client({ ...IDENTITY_ROW, session_user_name: 'sara_app' })),
    refusedWith('SESSION_ROLE')
  )
  assert.equal(queries.length, 1)
  assert.doesNotMatch(queries[0], /pg_control_system/u)
  queries.length = 0
  const identity = await readIdentity(client(IDENTITY_ROW))
  assert.equal(identity.systemIdentifier, IDENTITY_ROW.system_identifier)
  assert.equal(queries.length, 2)
  assert.match(queries[1], /pg_control_system/u)
})
