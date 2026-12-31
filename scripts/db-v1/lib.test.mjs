import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { chmod, lstat, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import test from 'node:test'

import {
  DbV1Error,
  EXPECTED_BASELINE_FILES,
  FLYWAY_ALLOWED_COMMANDS,
  MIGRATION_EXECUTOR_HBA_ASSERTION_SQL,
  SHARED_ADOPTION_WRITER_INVENTORY_SHA256,
  SHARED_ADOPTION_WRITERS,
  adoptionRoute,
  assertDisposableTargetCandidate,
  assertCommandRole,
  assertManifestToolchain,
  assertMutationAuthorization,
  buildAdoptionDataEvidenceDocument,
  buildFlywayInvocation,
  buildPsqlFileInvocation,
  canonicalJson,
  classifyGovernedTarget,
  computeBaselinePackageSha256,
  computeFlywayHistorySha256,
  computeFlywayChecksum,
  deriveExpectedFlywayHistory,
  expectedAdoptAuthorization,
  expectedFlywayHistoryArtifact,
  expectedMigrateAuthorization,
  jdbcConnectionEnvironment,
  loadBaselineManifest,
  loadExpectedFlywayHistory,
  loadSharedAdoptionEvidence,
  parseTargetConfiguration,
  resolveRepositoryReleaseCommit,
  schemaV1AdoptionReleaseBinding,
  sha256,
  validateAdoptionDataEvidenceDocument,
  validateBackupEvidenceDocument,
  validateEpochState,
  validateObservedIdentity,
  validateSharedMigrationProofBundle,
  validateWriterPauseEvidence,
  verificationSqlFiles,
  __testOnlyValidateBackupEvidenceDocumentWithSnapshot,
} from './lib.mjs'

const targetEnvironment = (overrides = {}) => ({
  SARA_DB_V1_DATABASE_URL:
    'postgresql://migration%5Frole:s3cr%3Aet@127.0.0.1:25432/sara_v1?sslmode=disable',
  SARA_DB_V1_EXPECT_DATABASE: 'sara_v1',
  SARA_DB_V1_EXPECT_DATABASE_OID: '16384',
  SARA_DB_V1_EXPECT_ROLE: 'migration_role',
  SARA_DB_V1_EXPECT_SERVER_ADDRESS: '172.18.0.2',
  SARA_DB_V1_EXPECT_SERVER_PORT: '5432',
  SARA_DB_V1_EXPECT_SYSTEM_IDENTIFIER: '7554321098765432109',
  SARA_DB_V1_TARGET_CLASS: 'disposable',
  ...overrides,
})

const observedIdentity = {
  database_name: 'sara_v1',
  database_oid: '16384',
  role_name: 'migration_role',
  server_address: '172.18.0.2',
  server_port: '5432',
  server_version: '17.6 (Ubuntu 17.6-1.pgdg22.04+1)',
  server_version_num: '170006',
  system_identifier: '7554321098765432109',
}

const seal = (unsigned) => ({ ...unsigned, sha256: sha256(canonicalJson(unsigned)) })
const reseal = ({ sha256: _sha256, ...unsigned }) => seal(unsigned)

const observedRootFile = ({ bytes, inode, path }) => {
  const content = Buffer.from(bytes)
  const metadata = Object.freeze({
    ctimeMs: 1,
    device: '42',
    gid: 0,
    inode: String(inode),
    isFile: true,
    isSymbolicLink: false,
    mode: 0o600,
    mtimeMs: 1,
    nlink: 1,
    size: content.length,
    uid: 0,
  })
  return Object.freeze({
    canonicalPath: path,
    contentBase64: content.toString('base64'),
    contentSha256: sha256(content),
    descriptorAfter: metadata,
    descriptorBefore: metadata,
    path,
    pathMetadata: metadata,
  })
}

const backupObservation = ({ dump, dumpPath, proofBytes, proofPath }) =>
  Object.freeze({
    backupArtifact: Object.freeze({
      ...observedRootFile({ bytes: dump, inode: 100, path: dumpPath }),
      contentBase64: null,
    }),
    restoreProof: observedRootFile({ bytes: proofBytes, inode: 101, path: proofPath }),
  })

const replaceObservedMetadata = (observation, artifact, phase, replacement) => {
  const currentArtifact = observation[artifact]
  return Object.freeze({
    ...observation,
    [artifact]: Object.freeze({
      ...currentArtifact,
      [phase]: Object.freeze({ ...currentArtifact[phase], ...replacement }),
    }),
  })
}

test('the active runner uses the canonical executor HBA assertion function', () => {
  assert.equal(
    MIGRATION_EXECUTOR_HBA_ASSERTION_SQL,
    'SELECT public.sara_assert_migration_executor_hba_v1()'
  )
})

test('target configuration keeps credentials out of the JDBC URL', () => {
  const target = parseTargetConfiguration(targetEnvironment())
  const flyway = jdbcConnectionEnvironment(target)
  assert.equal(flyway.FLYWAY_USER, 'migration_role')
  assert.equal(flyway.FLYWAY_PASSWORD, 's3cr:et')
  assert.equal(flyway.FLYWAY_URL, 'jdbc:postgresql://127.0.0.1:25432/sara_v1?sslmode=disable')
  assert.doesNotMatch(flyway.FLYWAY_URL, /s3cr|migration_role/u)
})

test('target credentials accept only an owner-only canonical password file', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'sara-db-v1-password-'))
  context.after(() => rm(directory, { force: true, recursive: true }))
  const passwordPath = join(directory, 'database-password')
  const linkedPath = join(directory, 'database-password-link')
  await writeFile(passwordPath, 'file-only-secret\n', { mode: 0o600 })
  const environment = targetEnvironment({
    SARA_DB_V1_DATABASE_PASSWORD_FILE: passwordPath,
    SARA_DB_V1_DATABASE_URL:
      'postgresql://migration%5Frole@127.0.0.1:25432/sara_v1?sslmode=disable',
  })
  const target = parseTargetConfiguration(environment)
  assert.equal(target.password, 'file-only-secret')
  assert.equal(jdbcConnectionEnvironment(target).FLYWAY_PASSWORD, 'file-only-secret')

  assert.throws(
    () =>
      parseTargetConfiguration({
        ...environment,
        SARA_DB_V1_DATABASE_URL:
          'postgresql://migration%5Frole:url-secret@127.0.0.1:25432/sara_v1?sslmode=disable',
      }),
    /AMBIGUOUS_DATABASE_CREDENTIAL/u
  )
  await chmod(passwordPath, 0o640)
  assert.throws(() => parseTargetConfiguration(environment), /INVALID_DATABASE_PASSWORD_FILE/u)
  await chmod(passwordPath, 0o600)
  await symlink(passwordPath, linkedPath)
  assert.throws(
    () =>
      parseTargetConfiguration({
        ...environment,
        SARA_DB_V1_DATABASE_PASSWORD_FILE: linkedPath,
      }),
    /INVALID_DATABASE_PASSWORD_FILE/u
  )
  assert.throws(
    () =>
      parseTargetConfiguration({
        ...environment,
        SARA_DB_V1_DATABASE_PASSWORD_FILE: undefined,
      }),
    /DATABASE_CREDENTIAL_REQUIRED/u
  )
})

test('Demo bootstrap accepts its root-only read-only password file without changing other targets', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'sara-db-v1-demo-password-'))
  context.after(() => rm(directory, { force: true, recursive: true }))
  const passwordPath = join(directory, 'database-password')
  await writeFile(passwordPath, 'demo-only-secret\n', { mode: 0o400 })
  const demoTarget = parseTargetConfiguration({
    SARA_DB_V1_DATABASE_URL: 'postgres://postgres@127.0.0.1:55322/postgres',
    SARA_DB_V1_DATABASE_PASSWORD_FILE: passwordPath,
    SARA_DB_V1_EXPECT_DATABASE: 'postgres',
    SARA_DB_V1_EXPECT_ROLE: 'postgres',
    SARA_DB_V1_EXPECT_SERVER_PORT: '5432',
    SARA_DB_V1_TARGET_CLASS: 'demo-bootstrap',
  })
  assert.equal(demoTarget.password, 'demo-only-secret')

  assert.throws(
    () =>
      parseTargetConfiguration(
        targetEnvironment({
          SARA_DB_V1_DATABASE_URL:
            'postgresql://migration%5Frole@127.0.0.1:25432/sara_v1?sslmode=disable',
          SARA_DB_V1_DATABASE_PASSWORD_FILE: passwordPath,
        })
      ),
    /INVALID_DATABASE_PASSWORD_FILE/u
  )
})

test('target identity requires every independently expected value', () => {
  const target = parseTargetConfiguration(targetEnvironment())
  assert.deepEqual(validateObservedIdentity(target, observedIdentity), {
    database: 'sara_v1',
    databaseOid: '16384',
    role: 'migration_role',
    serverAddress: '172.18.0.2',
    serverPort: '5432',
    serverVersion: '17.6 (Ubuntu 17.6-1.pgdg22.04+1)',
    serverVersionNum: '170006',
    systemIdentifier: '7554321098765432109',
  })
  assert.throws(
    () => validateObservedIdentity(target, { ...observedIdentity, database_oid: '16385' }),
    /TARGET_IDENTITY_MISMATCH: databaseOid/u
  )
})

test('target PostgreSQL version must agree with the immutable baseline runtime pin', () => {
  const target = parseTargetConfiguration(targetEnvironment())
  const manifest = {
    postgresImage: {
      reference: 'public.ecr.aws/supabase/postgres:17.6.1.074',
    },
  }
  assert.doesNotThrow(() => validateObservedIdentity(target, observedIdentity, manifest))
  assert.throws(
    () =>
      validateObservedIdentity(
        target,
        { ...observedIdentity, server_version_num: '170005' },
        manifest
      ),
    /POSTGRES_VERSION_MISMATCH/u
  )
})

test('commands are restricted to their dedicated connection roles', () => {
  const target = parseTargetConfiguration(targetEnvironment())
  assert.throws(() => assertCommandRole({ command: 'migrate', target }), /COMMAND_ROLE_DENIED/u)
  assert.doesNotThrow(() =>
    assertCommandRole({
      command: 'migrate',
      target: { ...target, expectedRole: 'sara_migration_executor' },
    })
  )
  for (const command of ['fresh', 'adopt-v1', 'prepare-adoption-restore']) {
    assert.doesNotThrow(() =>
      assertCommandRole({ command, target: { ...target, expectedRole: 'supabase_admin' } })
    )
    assert.throws(
      () =>
        assertCommandRole({
          command,
          target: { ...target, expectedRole: 'sara_migration_executor' },
        }),
      /COMMAND_ROLE_DENIED/u
    )
  }
  assert.doesNotThrow(() =>
    assertCommandRole({ command: 'fresh', target: { ...target, expectedRole: 'postgres' } })
  )
  assert.throws(
    () =>
      assertCommandRole({ command: 'adopt-v1', target: { ...target, expectedRole: 'postgres' } }),
    /COMMAND_ROLE_DENIED/u
  )
  assert.throws(
    () =>
      assertCommandRole({
        command: 'prepare-adoption-restore',
        target: { ...target, expectedRole: 'postgres' },
      }),
    /COMMAND_ROLE_DENIED/u
  )
})

test('cutover data verification runs only before epoch registration', () => {
  const pinned = (file) => ({ boardsContract: null, file, runtimeBoundaryContract: null })
  assert.deepEqual(verificationSqlFiles('fresh-pre-registration'), [
    pinned('database/schema-v1/verify.sql'),
  ])
  assert.deepEqual(verificationSqlFiles('pre-registration'), [
    pinned('database/cutover/schema-v1/verify-data.sql'),
    pinned('database/schema-v1/verify.sql'),
  ])
  // The registered phase uses both replacement contracts so they can check applied history.
  assert.deepEqual(verificationSqlFiles('registered'), [
    {
      boardsContract: 'scripts/db-v1/verify-boards-either-owner.sql',
      file: 'database/schema-v1/verify.sql',
      runtimeBoundaryContract: 'scripts/db-v1/verify-runtime-boundary-contact-table.sql',
    },
  ])
  assert.throws(() => verificationSqlFiles('unknown'), /INVALID_VERIFICATION_PHASE/u)
})

test('the Flyway invocation is immutable, allowlisted, and secret-free', () => {
  const target = parseTargetConfiguration(targetEnvironment())
  const lock = {
    reference:
      'docker.io/redgate/flyway@sha256:8a18f15fb16fd54bd560949650d1d2a68f36e3b3fdf3f92c3088c45aae220bca',
  }
  const invocation = buildFlywayInvocation({ command: 'migrate', lock, rootPath: '/repo', target })
  const renderedArguments = invocation.args.join(' ')
  assert.doesNotMatch(renderedArguments, /s3cr|migration_role|postgresql:\/\//u)
  assert.match(renderedArguments, /-baselineOnMigrate=false/u)
  assert.match(renderedArguments, /-placeholderReplacement=false/u)
  assert.match(renderedArguments, /-validateMigrationNaming=true/u)
  assert.match(renderedArguments, /-locations=filesystem:\/workspace\/database\/migrations/u)
  assert.equal(invocation.env.FLYWAY_PASSWORD, 's3cr:et')
  assert.deepEqual(FLYWAY_ALLOWED_COMMANDS, ['baseline', 'info', 'migrate', 'validate'])
  assert.throws(
    () => buildFlywayInvocation({ command: 'clean', lock, rootPath: '/repo', target }),
    /FLYWAY_COMMAND_DENIED/u
  )
  assert.throws(
    () => buildFlywayInvocation({ command: 'repair', lock, rootPath: '/repo', target }),
    /FLYWAY_COMMAND_DENIED/u
  )
})

test('SQL files execute only through the baseline-pinned PostgreSQL image', () => {
  const target = parseTargetConfiguration(targetEnvironment())
  const manifest = {
    flyway: {
      artifact: 'docker.io/redgate/flyway:13.6.0',
      digest: `sha256:${'b'.repeat(64)}`,
      version: '13.6.0',
    },
    postgresImage: {
      digest: `sha256:${'c'.repeat(64)}`,
      reference: 'public.ecr.aws/supabase/postgres:17.6.1.074',
    },
  }
  const lock = {
    image: 'docker.io/redgate/flyway',
    manifest_digest: `sha256:${'b'.repeat(64)}`,
    reference: `docker.io/redgate/flyway@sha256:${'b'.repeat(64)}`,
    version: '13.6.0',
  }
  assert.deepEqual(assertManifestToolchain({ lock, manifest }), {
    flyway: lock.reference,
    postgres: `public.ecr.aws/supabase/postgres@sha256:${'c'.repeat(64)}`,
  })
  const invocation = buildPsqlFileInvocation({
    file: 'database/schema-v1/verify.sql',
    manifest,
    rootPath: '/repo',
    target,
  })
  const rendered = invocation.args.join(' ')
  assert.match(
    rendered,
    new RegExp(`public\\.ecr\\.aws/supabase/postgres@sha256:${'c'.repeat(64)}`, 'u')
  )
  assert.match(rendered, /--entrypoint=psql/u)
  assert.doesNotMatch(rendered, /--single-transaction/u)
  assert.doesNotMatch(rendered, /s3cr|postgresql:\/\//u)
  assert.equal(invocation.env.PGPASSWORD, 's3cr:et')
  const transactionalInvocation = buildPsqlFileInvocation({
    file: 'database/schema-v1/reference-seeds.sql',
    manifest,
    rootPath: '/repo',
    singleTransaction: true,
    target,
  })
  assert.match(transactionalInvocation.args.join(' '), /--single-transaction/u)
  assert.doesNotMatch(rendered, /--interactive|--file -/u)
  const stdinInvocation = buildPsqlFileInvocation({
    file: 'database/schema-v1/verify.sql',
    manifest,
    rootPath: '/repo',
    stdin: true,
    target,
  })
  const stdinArgs = stdinInvocation.args
  assert.equal(stdinArgs[stdinArgs.indexOf('--rm') + 1], '--interactive')
  assert.equal(stdinArgs[stdinArgs.indexOf('--file') + 1], '-')
  assert.doesNotMatch(stdinArgs.join(' '), /\/workspace\/database/u)
  assert.throws(
    () =>
      assertManifestToolchain({
        lock: { ...lock, version: '13.5.0' },
        manifest,
      }),
    /TOOLCHAIN_PIN_MISMATCH/u
  )
})

test('governed runtime classification cannot be spoofed by caller labels', () => {
  const target = parseTargetConfiguration(targetEnvironment())
  const manifest = {
    postgresImage: {
      digest: `sha256:${'c'.repeat(64)}`,
      reference: 'public.ecr.aws/supabase/postgres:17.6.1.074',
    },
  }
  const identity = validateObservedIdentity(target, observedIdentity, manifest)
  const inspection = {
    Config: {
      Image: `public.ecr.aws/supabase/postgres@sha256:${'c'.repeat(64)}`,
      Labels: { 'com.getsara.test-db.identity': 'sara-local-postgres-test-v1' },
    },
    HostConfig: {
      PortBindings: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '25432' }] },
    },
    Id: 'd'.repeat(64),
    Name: '/sara-postgres-test',
    NetworkSettings: { Networks: { bridge: { IPAddress: '172.18.0.2' } } },
    State: { Running: true },
  }
  assert.equal(
    classifyGovernedTarget({ identity, inspection, manifest, target }).targetClass,
    'disposable'
  )
  const loopbackTarget = parseTargetConfiguration(
    targetEnvironment({ SARA_DB_V1_EXPECT_SERVER_ADDRESS: '127.0.0.1/32' })
  )
  const loopbackIdentity = validateObservedIdentity(
    loopbackTarget,
    { ...observedIdentity, server_address: '127.0.0.1/32' },
    manifest
  )
  assert.equal(
    classifyGovernedTarget({
      identity: loopbackIdentity,
      inspection,
      manifest,
      target: loopbackTarget,
    }).targetClass,
    'disposable'
  )
  // Ein Container, der vom Tag gestartet wurde, traegt den Tag in Config.Image, auch wenn seine
  // Bytes exakt der gepinnte Digest sind. Gebunden wird der Inhalt, nicht die Schreibweise.
  const taggedByReference = {
    ...inspection,
    Config: { ...inspection.Config, Image: manifest.postgresImage.reference },
    Image: manifest.postgresImage.digest,
  }
  assert.equal(
    classifyGovernedTarget({ identity, inspection: taggedByReference, manifest, target })
      .targetClass,
    'disposable'
  )
  assert.throws(
    () =>
      classifyGovernedTarget({
        identity,
        inspection: {
          ...inspection,
          Config: { ...inspection.Config, Image: manifest.postgresImage.reference },
          Image: `sha256:${'9'.repeat(64)}`,
        },
        manifest,
        target,
      }),
    /POSTGRES_RUNTIME_MISMATCH/u
  )
  // Eine Veroeffentlichung auf allen Schnittstellen ist die gebundene reale Bindung; eine andere
  // konkrete Schnittstelle bleibt ein Fehlschlag.
  const publishedEverywhere = {
    ...inspection,
    HostConfig: { PortBindings: { '5432/tcp': [{ HostIp: '', HostPort: '25432' }] } },
  }
  assert.equal(
    classifyGovernedTarget({ identity, inspection: publishedEverywhere, manifest, target })
      .targetClass,
    'disposable'
  )
  assert.throws(
    () =>
      classifyGovernedTarget({
        identity,
        inspection: {
          ...inspection,
          HostConfig: { PortBindings: { '5432/tcp': [{ HostIp: '10.0.0.5', HostPort: '25432' }] } },
        },
        manifest,
        target,
      }),
    /POSTGRES_RUNTIME_MISMATCH/u
  )
  assert.throws(
    () => classifyGovernedTarget({ identity, inspection: null, manifest, target }),
    /POSTGRES_RUNTIME_MISMATCH/u
  )
  assert.throws(
    () =>
      classifyGovernedTarget({
        identity,
        inspection: {
          ...inspection,
          Config: { ...inspection.Config, Labels: {} },
        },
        manifest,
        target,
      }),
    /DISPOSABLE_RUNTIME_REQUIRED/u
  )
  const live = parseTargetConfiguration(
    targetEnvironment({
      SARA_DB_V1_DATABASE_URL: 'postgresql://migration%5Frole:s3cr%3Aet@127.0.0.1:54322/sara_v1',
    })
  )
  assert.throws(
    () => classifyGovernedTarget({ identity, inspection, manifest, target: live }),
    /LIVE_TARGET_CLASS_DENIED/u
  )
})

test('disposable authorization depends on runtime proof and shared writes remain bound', () => {
  const manifest = { packageSha256: 'a'.repeat(64) }
  const disposable = parseTargetConfiguration(targetEnvironment())
  assert.doesNotThrow(() =>
    assertMutationAuthorization({
      command: 'migrate',
      environment: targetEnvironment(),
      manifest,
      target: disposable,
    })
  )

  const sharedEnvironment = targetEnvironment({
    SARA_DB_V1_TARGET_CLASS: 'shared',
  })
  const shared = parseTargetConfiguration(sharedEnvironment)
  const expectedHistory = { migrationSetSha256: 'e'.repeat(64) }
  const releaseCommitSha = 'd'.repeat(40)
  const releaseBinding = {
    baseline_package_sha256: 'a'.repeat(64),
    cutover_manifest_sha256: 'b'.repeat(64),
    cutover_upgrade_sha256: 'c'.repeat(64),
    producer_git_commit_sha: releaseCommitSha,
  }
  sharedEnvironment.SARA_DB_V1_ADOPT_AUTHORIZATION = expectedAdoptAuthorization({
    releaseBinding,
    target: shared,
  })
  assert.doesNotThrow(() =>
    assertMutationAuthorization({
      command: 'adopt-v1',
      environment: sharedEnvironment,
      manifest,
      releaseBinding,
      target: shared,
    })
  )
  assert.throws(
    () =>
      assertMutationAuthorization({
        command: 'adopt-v1',
        environment: {
          ...sharedEnvironment,
          SARA_DB_V1_ADOPT_AUTHORIZATION: `${sharedEnvironment.SARA_DB_V1_ADOPT_AUTHORIZATION}0`,
        },
        manifest,
        releaseBinding,
        target: shared,
      }),
    /MUTATION_AUTHORIZATION_REQUIRED/u
  )
  assert.throws(
    () =>
      assertMutationAuthorization({
        command: 'fresh',
        environment: sharedEnvironment,
        manifest,
        target: shared,
      }),
    /SHARED_FRESH_DENIED/u
  )
  assert.throws(
    () =>
      assertMutationAuthorization({
        command: 'migrate',
        environment: sharedEnvironment,
        manifest,
        target: shared,
      }),
    /INVALID_MIGRATION_RELEASE/u
  )
  assert.doesNotThrow(() =>
    assertMutationAuthorization({
      command: 'migrate',
      environment: {
        ...sharedEnvironment,
        SARA_DB_V1_MUTATION_AUTHORIZATION: expectedMigrateAuthorization({
          expectedHistory,
          manifest,
          releaseCommitSha,
          target: shared,
        }),
      },
      expectedHistory,
      manifest,
      releaseCommitSha,
      target: shared,
    })
  )
  assert.throws(
    () =>
      assertMutationAuthorization({
        command: 'migrate',
        environment: {
          ...sharedEnvironment,
          SARA_DB_V1_MUTATION_AUTHORIZATION: expectedMigrateAuthorization({
            expectedHistory,
            manifest,
            releaseCommitSha,
            target: shared,
          }),
        },
        expectedHistory: { migrationSetSha256: 'f'.repeat(64) },
        manifest,
        releaseCommitSha,
        target: shared,
      }),
    /MUTATION_AUTHORIZATION_REQUIRED/u
  )
  assert.throws(
    () =>
      assertMutationAuthorization({
        command: 'migrate',
        environment: {
          ...sharedEnvironment,
          SARA_DB_V1_MUTATION_AUTHORIZATION: expectedMigrateAuthorization({
            expectedHistory,
            manifest,
            releaseCommitSha,
            target: shared,
          }),
        },
        expectedHistory,
        manifest,
        releaseCommitSha: 'f'.repeat(40),
        target: shared,
      }),
    /MUTATION_AUTHORIZATION_REQUIRED/u
  )
})

test('shared migrate validates root-opened backup and restore artifacts against current history', () => {
  const now = new Date('2026-09-12T18:05:00.000Z')
  const target = parseTargetConfiguration(
    targetEnvironment({
      SARA_DB_V1_DATABASE_URL:
        'postgresql://sara_migration_executor:s3cr%3Aet@127.0.0.1:54322/postgres?sslmode=disable',
      SARA_DB_V1_EXPECT_DATABASE: 'postgres',
      SARA_DB_V1_EXPECT_DATABASE_OID: '5',
      SARA_DB_V1_EXPECT_ROLE: 'sara_migration_executor',
      SARA_DB_V1_EXPECT_SERVER_ADDRESS: '172.18.0.2',
      SARA_DB_V1_EXPECT_SERVER_PORT: '5432',
      SARA_DB_V1_EXPECT_SYSTEM_IDENTIFIER: '7554321098765432109',
      SARA_DB_V1_TARGET_CLASS: 'shared',
    })
  )
  const identity = { serverAddress: target.expectedServerAddress }
  const manifest = {
    packageSha256: 'a'.repeat(64),
    postgresImage: { digest: `sha256:${'b'.repeat(64)}` },
  }
  const releaseCommitSha = 'c'.repeat(40)
  const releaseBinding = {
    baseline_package_sha256: manifest.packageSha256,
    cutover_manifest_sha256: 'd'.repeat(64),
    cutover_upgrade_sha256: 'e'.repeat(64),
    producer_git_commit_sha: releaseCommitSha,
  }
  const currentHistory = {
    flywayHistorySha256: 'f'.repeat(64),
    rows: [{ installed_rank: 1 }],
  }
  const expectedHistory = {
    flywayHistorySha256: '1'.repeat(64),
    migrationSetSha256: '2'.repeat(64),
    rows: [...currentHistory.rows, { installed_rank: 2 }],
  }
  const mutationAuthorization = expectedMigrateAuthorization({
    expectedHistory,
    manifest,
    releaseCommitSha,
    target,
  })
  const backupBytes = Buffer.alloc(42, 0x61)
  const backupSha256 = sha256(backupBytes)
  const restoreManifest = seal({
    artifact: { bytes: backupBytes.length, sha256: backupSha256 },
    bindings: {
      ...releaseBinding,
      flyway_history_sha256: currentHistory.flywayHistorySha256,
      schema_epoch: 'schema-v1',
    },
    database_restore_state: {},
    database_restore_state_sha256: sha256(canonicalJson({})),
    image_digest: `public.ecr.aws/supabase/postgres@${manifest.postgresImage.digest}`,
    producer: {},
    restore_metadata: {},
    restore_metadata_sha256: sha256(canonicalJson({})),
    schema: 'sara.db-restore-manifest.v1',
    source: {
      database_name: target.expectedDatabase,
      database_oid: target.expectedDatabaseOid,
      system_identifier: target.expectedSystemIdentifier,
    },
    source_catalog: {},
    source_catalog_sha256: sha256(canonicalJson({})),
    source_snapshot: {},
  })
  const restoreManifestBytes = Buffer.from(`${JSON.stringify(restoreManifest, null, 2)}\n`, 'utf8')
  const restoreProof = seal({
    artifact: {
      bytes: backupBytes.length,
      restore_manifest_bytes: restoreManifestBytes.length,
      restore_manifest_sha256: sha256(restoreManifestBytes),
      sha256: backupSha256,
    },
    bindings: {
      ...releaseBinding,
      flyway_history_sha256: currentHistory.flywayHistorySha256,
      schema_epoch: 'schema-v1',
    },
    failed_gates: [],
    gates: [{ passed: true }],
    generated_at: '2026-09-12T17:59:30.000Z',
    passed: true,
    restored: {
      database_name: 'sara_restore_proof',
      database_oid: '999',
      system_identifier: '9999999999999999999',
    },
    schema: 'sara.db-restore-proof.schema-v1.v1',
    source: {
      database_name: target.expectedDatabase,
      database_oid: target.expectedDatabaseOid,
      system_identifier: target.expectedSystemIdentifier,
    },
  })
  const restoreProofBytes = Buffer.from(`${JSON.stringify(restoreProof, null, 2)}\n`, 'utf8')
  const backupEvidence = seal({
    ...releaseBinding,
    approval_token_sha256: sha256(mutationAuthorization),
    backup: {
      artifact_path: '/srv/sara/backups/infra/schema-v1-backup/database.dump',
      bytes: backupBytes.length,
      sha256: backupSha256,
      snapshot_completed_at: '2026-09-12T17:59:00.000Z',
      snapshot_started_at: '2026-09-12T17:58:00.000Z',
    },
    captured_at: '2026-09-12T18:00:00.000Z',
    flyway_history_sha256: currentHistory.flywayHistorySha256,
    restore_proof: {
      content_sha256: restoreProof.sha256,
      report_path: '/srv/sara/backups/infra/db-restore/db-integrity/restore-proof.json',
      report_sha256: sha256(restoreProofBytes),
      restore_manifest_bytes: restoreManifestBytes.length,
      restore_manifest_path: '/srv/sara/backups/infra/schema-v1-backup/restore-manifest.json',
      restore_manifest_sha256: sha256(restoreManifestBytes),
    },
    schema: 'sara.db-backup-evidence.schema-v1.v1',
    schema_epoch: 'schema-v1',
    target: {
      database_name: target.expectedDatabase,
      database_oid: target.expectedDatabaseOid,
      host: target.host,
      port: target.port,
      role_name: 'postgres',
      system_identifier: target.expectedSystemIdentifier,
    },
    toolchain: {
      image_digest: `public.ecr.aws/supabase/postgres@${manifest.postgresImage.digest}`,
    },
  })
  const backupEvidenceBytes = Buffer.from(`${JSON.stringify(backupEvidence, null, 2)}\n`, 'utf8')
  const artifacts = {
    backup: { sha256: backupSha256, size: backupBytes.length },
    backupEvidence: {
      bytes: backupEvidenceBytes,
      document: backupEvidence,
      sha256: sha256(backupEvidenceBytes),
      size: backupEvidenceBytes.length,
    },
    restoreManifest: {
      bytes: restoreManifestBytes,
      document: restoreManifest,
      sha256: sha256(restoreManifestBytes),
      size: restoreManifestBytes.length,
    },
    restoreProof: {
      bytes: restoreProofBytes,
      document: restoreProof,
      sha256: sha256(restoreProofBytes),
      size: restoreProofBytes.length,
    },
  }
  const validate = (overrides = {}) =>
    validateSharedMigrationProofBundle({
      artifacts,
      currentHistory,
      expectedHistory,
      identity,
      manifest,
      mutationAuthorization,
      now,
      releaseBinding,
      releaseCommitSha,
      target,
      ...overrides,
    })
  assert.deepEqual(validate(), {
    backupEvidenceSha256: backupEvidence.sha256,
    mutationAuthorizationSha256: sha256(mutationAuthorization),
    preMigrationFlywayHistorySha256: currentHistory.flywayHistorySha256,
    preMigrationRowCount: 1,
  })
  // Zweiter Pruefer derselben Quellrolle. Er muss dieselbe geprueft zugelassene Menge kennen
  // wie der Evidenz-Lader, sonst scheitert eine gueltige Zeremonie erst hier.
  const artifactsWithSourceRole = (roleName) => {
    const { sha256: unusedDigest, ...unsigned } = backupEvidence
    const document = seal({ ...unsigned, target: { ...unsigned.target, role_name: roleName } })
    const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8')
    return {
      ...artifacts,
      backupEvidence: { bytes, document, sha256: sha256(bytes), size: bytes.length },
    }
  }
  assert.doesNotThrow(() => validate({ artifacts: artifactsWithSourceRole('supabase_admin') }))
  assert.throws(
    () => validate({ artifacts: artifactsWithSourceRole('sara_app') }),
    /INVALID_MIGRATION_PROOF/u
  )
  assert.throws(
    () => validate({ now: new Date('2026-09-13T18:00:01.000Z') }),
    /INVALID_MIGRATION_PROOF/u
  )
  assert.throws(() => validate({ releaseCommitSha: '9'.repeat(40) }), /INVALID_MIGRATION_PROOF/u)
  assert.throws(
    () =>
      validate({
        expectedHistory: { ...expectedHistory, migrationSetSha256: '9'.repeat(64) },
      }),
    /INVALID_MIGRATION_PROOF/u
  )
  assert.throws(
    () =>
      validate({
        currentHistory: { ...currentHistory, flywayHistorySha256: '9'.repeat(64) },
      }),
    /INVALID_MIGRATION_PROOF/u
  )
  assert.throws(
    () =>
      validate({
        mutationAuthorization: `${mutationAuthorization}-forged`,
      }),
    /INVALID_MIGRATION_PROOF/u
  )
  const forgedEvidence = reseal({
    ...backupEvidence,
    backup: { ...backupEvidence.backup, sha256: '9'.repeat(64) },
  })
  const forgedEvidenceBytes = Buffer.from(`${JSON.stringify(forgedEvidence, null, 2)}\n`, 'utf8')
  assert.throws(
    () =>
      validate({
        artifacts: {
          ...artifacts,
          backupEvidence: {
            bytes: forgedEvidenceBytes,
            document: forgedEvidence,
            sha256: sha256(forgedEvidenceBytes),
            size: forgedEvidenceBytes.length,
          },
        },
      }),
    /INVALID_MIGRATION_PROOF/u
  )
})

test('classifier-only target preflight rejects shared and live endpoints before connection', () => {
  assert.doesNotThrow(() =>
    assertDisposableTargetCandidate(parseTargetConfiguration(targetEnvironment()))
  )
  assert.throws(
    () =>
      assertDisposableTargetCandidate(
        parseTargetConfiguration(targetEnvironment({ SARA_DB_V1_TARGET_CLASS: 'shared' }))
      ),
    /DISPOSABLE_RUNTIME_REQUIRED/u
  )
  assert.throws(
    () =>
      assertDisposableTargetCandidate(
        parseTargetConfiguration(
          targetEnvironment({
            SARA_DB_V1_DATABASE_URL:
              'postgresql://migration%5Frole:s3cr%3Aet@127.0.0.1:54322/sara_v1',
          })
        )
      ),
    /DISPOSABLE_RUNTIME_REQUIRED/u
  )
})

test('baseline manifest binds the ordered payload names and bytes', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'sara-schema-v1-manifest-'))
  context.after(() => rm(root, { force: true, recursive: true }))
  const files = []
  for (const [index, path] of EXPECTED_BASELINE_FILES.entries()) {
    const absolute = join(root, path)
    await mkdir(join(absolute, '..'), { recursive: true })
    const contents = `-- baseline payload ${index}\n`
    await writeFile(absolute, contents)
    files.push({ path, sha256: sha256(contents) })
  }
  const manifestWithoutSha256 = {
    files,
    flyway: {
      artifact: 'docker.io/redgate/flyway:13.6.0',
      digest: `sha256:${'b'.repeat(64)}`,
      version: '13.6.0',
    },
    generated_by: 'scripts/schema-v1/build-baseline.mjs',
    postgres_image: {
      digest: `sha256:${'c'.repeat(64)}`,
      reference: 'supabase/postgres:unit',
    },
    schema: 'sara.schema-v1-manifest.v1',
  }
  const manifest = {
    ...manifestWithoutSha256,
    sha256: computeBaselinePackageSha256(manifestWithoutSha256),
  }
  await writeFile(
    join(root, 'database/schema-v1/manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`
  )
  assert.equal(loadBaselineManifest(root).packageSha256, manifest.sha256)

  const missingMetadata = { ...manifestWithoutSha256 }
  delete missingMetadata.generated_by
  await writeFile(
    join(root, 'database/schema-v1/manifest.json'),
    JSON.stringify({
      ...missingMetadata,
      sha256: computeBaselinePackageSha256(missingMetadata),
    })
  )
  assert.throws(() => loadBaselineManifest(root), /INVALID_BASELINE_MANIFEST/u)

  await writeFile(
    join(root, 'database/schema-v1/manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`
  )

  await writeFile(join(root, EXPECTED_BASELINE_FILES[1]), '-- drift\n')
  assert.throws(() => loadBaselineManifest(root), /BASELINE_FILE_DRIFT/u)
})

test('baseline package canonical JSON recursively sorts keys and preserves array order', () => {
  const left = { z: [{ beta: 2, alpha: 1 }, 3], a: 'first' }
  const right = { a: 'first', z: [{ alpha: 1, beta: 2 }, 3] }
  assert.equal(canonicalJson(left), canonicalJson(right))
  assert.equal(canonicalJson(left), '{"a":"first","z":[{"alpha":1,"beta":2},3]}')
  assert.notEqual(canonicalJson({ values: [1, 2] }), canonicalJson({ values: [2, 1] }))
  assert.equal(canonicalJson({ 2: 'second', 10: 'first' }), '{"10":"first","2":"second"}')
})

test('epoch validation accepts only the frozen one-row interface', () => {
  const manifest = { packageSha256: 'd'.repeat(64) }
  const state = {
    columns: [
      { default: null, name: 'epoch', nullable: false, type: 'text' },
      { default: null, name: 'baseline_package_sha256', nullable: false, type: 'text' },
      { default: null, name: 'origin', nullable: false, type: 'text' },
      {
        default: 'clock_timestamp()',
        name: 'registered_at',
        nullable: false,
        type: 'timestamp with time zone',
      },
      { default: 'CURRENT_USER', name: 'registered_by', nullable: false, type: 'name' },
    ],
    forbiddenPrivileges: [],
    hasEpochCheck: true,
    hasEpochPrimaryKey: true,
    hasOriginCheck: true,
    hasShaCheck: true,
    owner: 'sara_migration_admin',
    relationKind: 'r',
    rows: [
      {
        baseline_package_sha256: 'd'.repeat(64),
        epoch: 'schema-v1',
        origin: 'adopted',
        registered_at: new Date('2026-09-12T00:00:00Z'),
        registered_by: 'sara_migration_admin',
      },
    ],
    statusExecuteRoles: ['sara_app', 'sara_migration_executor', 'sara_migration_admin'],
    statusForbiddenPrivileges: [],
    statusFunction: {
      configuration: ['search_path=pg_catalog'],
      owner: 'sara_migration_admin',
      result: 'TABLE(schema_epoch text, baseline_package_sha256 text, flyway_history_sha256 text)',
      securityDefiner: true,
      volatility: 's',
    },
    statusRows: [
      {
        baseline_package_sha256: 'd'.repeat(64),
        flyway_history_sha256: 'e'.repeat(64),
        schema_epoch: 'schema-v1',
      },
    ],
  }
  assert.equal(
    validateEpochState({ historySha256: 'e'.repeat(64), manifest, state }).origin,
    'adopted'
  )
  assert.throws(
    () => validateEpochState({ manifest, state: { ...state, rows: [] } }),
    /INVALID_EPOCH_REGISTRATION/u
  )
  assert.throws(
    () =>
      validateEpochState({
        historySha256: 'f'.repeat(64),
        manifest,
        state,
      }),
    /INVALID_STATUS_FUNCTION/u
  )
  assert.equal(
    validateEpochState({
      allowPendingHistory: true,
      manifest,
      state: { ...state, statusRows: [] },
    }).epoch,
    'schema-v1'
  )
  assert.throws(
    () =>
      validateEpochState({
        manifest,
        state: { ...state, forbiddenPrivileges: [{ role_name: 'sara_app' }] },
      }),
    /INVALID_EPOCH_TABLE/u
  )
  assert.equal(validateEpochState({ manifest, state: null }), null)
})

test('expected Flyway history has one canonical release-side digest', () => {
  const root = resolve(import.meta.dirname, '../..')
  const expected = loadExpectedFlywayHistory(root)
  assert.ok(expected.rows.length >= 50)
  assert.deepEqual(expected.rows[1], {
    installed_rank: 2,
    version: '20261006010000',
    description: 'board manifest install',
    type: 'SQL',
    script: 'V20261006010000__board_manifest_install.sql',
    checksum: 1076465006,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for attachment filename search (V20261007091000): one replaced search-vector
  // function, two new triggers, three rows.
  assert.deepEqual(expected.rows[2], {
    installed_rank: 3,
    version: '20261007091000',
    description: 'email search attachment filename',
    type: 'SQL',
    script: 'V20261007091000__email_search_attachment_filename.sql',
    checksum: -1299185232,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 17 (2026-10-08): V20261007110000 (attachment filename backfill
  // preservation trigger) and V20261007120000 (agent work review action index); five rows.
  assert.deepEqual(expected.rows[3], {
    installed_rank: 4,
    version: '20261007110000',
    description: 'email attachment filename backfill',
    type: 'SQL',
    script: 'V20261007110000__email_attachment_filename_backfill.sql',
    checksum: -1459621665,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  assert.deepEqual(expected.rows[4], {
    installed_rank: 5,
    version: '20261007120000',
    description: 'agent work review action index',
    type: 'SQL',
    script: 'V20261007120000__agent_work_review_action_index.sql',
    checksum: -1612581516,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 18 (2026-10-08): V20261008100000 (connector account identity
  // expand), V20261008101000 (connector definition revisions) and V20261008110000 (connector lease
  // release state); eight rows.
  assert.deepEqual(expected.rows[5], {
    installed_rank: 6,
    version: '20261008100000',
    description: 'connector account identity expand',
    type: 'SQL',
    script: 'V20261008100000__connector_account_identity_expand.sql',
    checksum: -1440530751,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  assert.deepEqual(expected.rows[6], {
    installed_rank: 7,
    version: '20261008101000',
    description: 'connector definition revisions',
    type: 'SQL',
    script: 'V20261008101000__connector_definition_revisions.sql',
    checksum: 219916433,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  assert.deepEqual(expected.rows[7], {
    installed_rank: 8,
    version: '20261008110000',
    description: 'connector lease release state',
    type: 'SQL',
    script: 'V20261008110000__connector_lease_release_state.sql',
    checksum: 667051663,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 19 (2026-10-08): V20261008120000 (company soft delete),
  // V20261008140000 (connector Pipedrive OAuth intent) and V20261008150000 (integration account
  // soft delete); eleven rows. Version 20261008130000 is an intentional gap.
  assert.deepEqual(expected.rows[8], {
    installed_rank: 9,
    version: '20261008120000',
    description: 'company soft delete',
    type: 'SQL',
    script: 'V20261008120000__company_soft_delete.sql',
    checksum: -1617769989,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  assert.deepEqual(expected.rows[9], {
    installed_rank: 10,
    version: '20261008140000',
    description: 'connector pipedrive oauth intent',
    type: 'SQL',
    script: 'V20261008140000__connector_pipedrive_oauth_intent.sql',
    checksum: 538123085,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  assert.deepEqual(expected.rows[10], {
    installed_rank: 11,
    version: '20261008150000',
    description: 'integration account soft delete',
    type: 'SQL',
    script: 'V20261008150000__integration_account_soft_delete.sql',
    checksum: -1643035247,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 20 (2026-10-08): V20261008170000 (company proposal decisions:
  // ai_proposal company link, decision provenance, nullable interaction_id); twelve rows. Versions
  // 20261008130000 and 20261008160000 are intentional gaps.
  assert.deepEqual(expected.rows[11], {
    installed_rank: 12,
    version: '20261008170000',
    description: 'company proposal decisions',
    type: 'SQL',
    script: 'V20261008170000__company_proposal_decisions.sql',
    checksum: -1213047376,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 21 (2026-10-08): V20261008180000 (company master plan note link;
  // validates the two train-20 proposal FKs) and V20261008181000 (work capture intake; renumbered
  // in the train from the lane's provisional 20261008210000, content identical); fourteen rows.
  assert.deepEqual(expected.rows[12], {
    installed_rank: 13,
    version: '20261008180000',
    description: 'company master plan note',
    type: 'SQL',
    script: 'V20261008180000__company_master_plan_note.sql',
    checksum: -2068573430,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  assert.deepEqual(expected.rows[13], {
    installed_rank: 14,
    version: '20261008181000',
    description: 'work capture intake',
    type: 'SQL',
    script: 'V20261008181000__work_capture_intake.sql',
    checksum: -2107596719,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 22 (2026-10-08): V20261008190000 (company assignees; validates
  // the train-21 company master plan note FK); fifteen rows.
  assert.deepEqual(expected.rows[14], {
    installed_rank: 15,
    version: '20261008190000',
    description: 'company assignees',
    type: 'SQL',
    script: 'V20261008190000__company_assignees.sql',
    checksum: 114403963,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 23 (2026-10-08): V20261008200000 (delivery acceptance decisions
  // and evidence); sixteen rows.
  assert.deepEqual(expected.rows[15], {
    installed_rank: 16,
    version: '20261008200000',
    description: 'company delivery acceptance',
    type: 'SQL',
    script: 'V20261008200000__company_delivery_acceptance.sql',
    checksum: 586273054,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 24 (2026-10-08): V20261008210000 (work capture triage) and
  // V20261008220000 (work capture asset privacy); eighteen rows.
  assert.deepEqual(expected.rows[16], {
    installed_rank: 17,
    version: '20261008210000',
    description: 'work capture triage',
    type: 'SQL',
    script: 'V20261008210000__work_capture_triage.sql',
    checksum: 2053190908,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  assert.deepEqual(expected.rows[17], {
    installed_rank: 18,
    version: '20261008220000',
    description: 'work capture asset privacy',
    type: 'SQL',
    script: 'V20261008220000__work_capture_asset_privacy.sql',
    checksum: 19633729,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 25 (2026-10-08): V20261008230000 (managed Pipedrive definition) and
  // V20261008231000 (company setup suggestions); twenty rows.
  assert.deepEqual(expected.rows[18], {
    installed_rank: 19,
    version: '20261008230000',
    description: 'managed pipedrive definition',
    type: 'SQL',
    script: 'V20261008230000__managed_pipedrive_definition.sql',
    checksum: 430605351,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  assert.deepEqual(expected.rows[19], {
    installed_rank: 20,
    version: '20261008231000',
    description: 'company setup suggestions',
    type: 'SQL',
    script: 'V20261008231000__company_setup_suggestions.sql',
    checksum: -722319909,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 26 (2026-10-08): V20261008232000 (company label membership);
  // twenty-one rows.
  assert.deepEqual(expected.rows[20], {
    installed_rank: 21,
    version: '20261008232000',
    description: 'company label membership',
    type: 'SQL',
    script: 'V20261008232000__company_label_membership.sql',
    checksum: 1885885873,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 27 (2026-10-08): V20261008233000 (generic contact source
  // provenance); twenty-two rows.
  assert.deepEqual(expected.rows[21], {
    installed_rank: 22,
    version: '20261008233000',
    description: 'generic contact source provenance',
    type: 'SQL',
    script: 'V20261008233000__generic_contact_source_provenance.sql',
    checksum: -1133432210,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 28 (2026-10-08): V20261008234000 (generic contact source
  // reassignment); twenty-three rows.
  assert.deepEqual(expected.rows[22], {
    installed_rank: 23,
    version: '20261008234000',
    description: 'generic contact source reassignment',
    type: 'SQL',
    script: 'V20261008234000__generic_contact_source_reassignment.sql',
    checksum: -197226635,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 29 (2026-10-08): V20261008235000 (work capture media
  // correction); twenty-four rows.
  assert.deepEqual(expected.rows[23], {
    installed_rank: 24,
    version: '20261008235000',
    description: 'work capture media correction',
    type: 'SQL',
    script: 'V20261008235000__work_capture_media_correction.sql',
    checksum: -283635162,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 30 (2026-10-08): V20261008235100 (company news watch rules,
  // findings and per-user dispositions); twenty-five rows.
  assert.deepEqual(expected.rows[24], {
    installed_rank: 25,
    version: '20261008235100',
    description: 'company news',
    type: 'SQL',
    script: 'V20261008235100__company_news.sql',
    checksum: -747458949,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 31 (2026-10-08): V20261008235200 (work capture privacy follow-up:
  // owner marker on the upload accounting tables, numeric-only quota aggregate); twenty-six rows.
  assert.deepEqual(expected.rows[25], {
    installed_rank: 26,
    version: '20261008235200',
    description: 'work capture privacy followup',
    type: 'SQL',
    script: 'V20261008235200__work_capture_privacy_followup.sql',
    checksum: -2056715804,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 32 (2026-10-08): V20261008235300 (structured company profile:
  // postal addresses, phone channel links, logo asset reference) and V20261008235400 (company news
  // source scope: mailbox-owner provenance and policies for communication findings); twenty-eight rows.
  assert.deepEqual(expected.rows[26], {
    installed_rank: 27,
    version: '20261008235300',
    description: 'company structured profile',
    type: 'SQL',
    script: 'V20261008235300__company_structured_profile.sql',
    checksum: -1122609063,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  assert.deepEqual(expected.rows[27], {
    installed_rank: 28,
    version: '20261008235400',
    description: 'company news source scope',
    type: 'SQL',
    script: 'V20261008235400__company_news_source_scope.sql',
    checksum: -90506803,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 33 (2026-10-08): V20261008235500 (work capture retention: due-only
  // purge prepare/finish entrypoints and metadata-only quota attempt expiry); twenty-nine rows.
  assert.deepEqual(expected.rows[28], {
    installed_rank: 29,
    version: '20261008235500',
    description: 'work capture retention',
    type: 'SQL',
    script: 'V20261008235500__work_capture_retention.sql',
    checksum: 984959588,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 34 (2026-10-08): V20261008235600 (company news mailbox dedupe: the
  // tenant-wide source/revision constraint becomes one web and one per-mailbox unique index); thirty rows.
  assert.deepEqual(expected.rows[29], {
    installed_rank: 30,
    version: '20261008235600',
    description: 'company news mailbox dedupe',
    type: 'SQL',
    script: 'V20261008235600__company_news_mailbox_dedupe.sql',
    checksum: -754286427,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 35 (2026-10-08): V20261008235700 (work capture retained reason: a due
  // trashed capture whose asset is still referenced is marked terminal instead of purged); thirty-one rows.
  assert.deepEqual(expected.rows[30], {
    installed_rank: 31,
    version: '20261008235700',
    description: 'work capture retained reason',
    type: 'SQL',
    script: 'V20261008235700__work_capture_retained_reason.sql',
    checksum: 852118915,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 36 (2026-10-08): V20261008235800 (company favourite: principal-scoped
  // personal favourite membership per company, visible to and writable by its own user only); thirty-two rows.
  assert.deepEqual(expected.rows[31], {
    installed_rank: 32,
    version: '20261008235800',
    description: 'company favourite',
    type: 'SQL',
    script: 'V20261008235800__company_favourite.sql',
    checksum: 978423953,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 37 (2026-10-08): V20261008235900 (work capture retention re-evaluation:
  // only durable references mark a due trashed capture; a marked capture is re-checked on every due scan
  // and becomes purgeable again when its last durable reference is gone); thirty-three rows.
  assert.deepEqual(expected.rows[32], {
    installed_rank: 33,
    version: '20261008235900',
    description: 'work capture retention reevaluation',
    type: 'SQL',
    script: 'V20261008235900__work_capture_retention_reevaluation.sql',
    checksum: -2051088278,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 38 (2026-10-08): V20261008235930 (per-capture isolation of the work
  // capture purge prepare), V20261008235945 + V20261008235946 (Gemini price versions) and
  // V20261008235950 (work capture handover receipts and the Task touch marker); thirty-seven rows.
  assert.deepEqual(expected.rows[33], {
    installed_rank: 34,
    version: '20261008235930',
    description: 'work capture purge prepare isolation',
    type: 'SQL',
    script: 'V20261008235930__work_capture_purge_prepare_isolation.sql',
    checksum: 45080395,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  assert.deepEqual(expected.rows[34], {
    installed_rank: 35,
    version: '20261008235945',
    description: 'ai pricing gemini',
    type: 'SQL',
    script: 'V20261008235945__ai_pricing_gemini.sql',
    checksum: -1995589180,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  assert.deepEqual(expected.rows[35], {
    installed_rank: 36,
    version: '20261008235946',
    description: 'ai pricing gemini transcribe',
    type: 'SQL',
    script: 'V20261008235946__ai_pricing_gemini_transcribe.sql',
    checksum: 1340536320,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  assert.deepEqual(expected.rows[36], {
    installed_rank: 37,
    version: '20261008235950',
    description: 'work capture handover',
    type: 'SQL',
    script: 'V20261008235950__work_capture_handover.sql',
    checksum: 704335297,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 39 (2026-10-08): V20261008235955 (exact-version read grants for the
  // human recipient of a handed-over capture's attachments) and V20261008235956 (tenant administrator
  // supersession of the AI cost budget); thirty-nine rows.
  assert.deepEqual(expected.rows[37], {
    installed_rank: 38,
    version: '20261008235955',
    description: 'work capture attachment grants',
    type: 'SQL',
    script: 'V20261008235955__work_capture_attachment_grants.sql',
    checksum: 2083626541,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  assert.deepEqual(expected.rows[38], {
    installed_rank: 39,
    version: '20261008235956',
    description: 'ai budget policy owner edit',
    type: 'SQL',
    script: 'V20261008235956__ai_budget_policy_owner_edit.sql',
    checksum: -205416560,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 40 (2026-10-08): V20261008235957 (forward correction of the applied
  // 235955: nested receipt shape in the grant guard, cheaper privacy SELECT policies, narrower definer
  // SELECT policies); forty rows.
  assert.deepEqual(expected.rows[39], {
    installed_rank: 40,
    version: '20261008235957',
    description: 'work capture attachment grant correction',
    type: 'SQL',
    script: 'V20261008235957__work_capture_attachment_grant_correction.sql',
    checksum: 920776675,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 41 (2026-10-08): V20261008235958 (attachment grants accept the
  // finalized stored states uploaded / processing / ready with a complete stored object); forty-one rows.
  assert.deepEqual(expected.rows[40], {
    installed_rank: 41,
    version: '20261008235958',
    description: 'work capture finalized attachment grants',
    type: 'SQL',
    script: 'V20261008235958__work_capture_finalized_attachment_grants.sql',
    checksum: 1824063941,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 42 (2026-10-08): V20261008235959 (Qwen price versions at rate 0,
  // plan-covered by owner decision, plus the free Qwen control-plane row); forty-two rows.
  assert.deepEqual(expected.rows[41], {
    installed_rank: 42,
    version: '20261008235959',
    description: 'ai pricing qwen plan covered',
    type: 'SQL',
    script: 'V20261008235959__ai_pricing_qwen_plan_covered.sql',
    checksum: 1039130551,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 43 (2026-10-09): V20261009000000 (a reservation whose own estimate
  // is known and costs 0 is stored as not blocking); forty-three rows.
  assert.deepEqual(expected.rows[42], {
    installed_rank: 43,
    version: '20261009000000',
    description: 'ai budget known zero reservation never blocks',
    type: 'SQL',
    script: 'V20261009000000__ai_budget_known_zero_reservation_never_blocks.sql',
    checksum: -954492472,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 44 (2026-10-09): V20261009074200 (tenant artifact templates as
  // immutable versions); forty-four rows.
  assert.deepEqual(expected.rows[43], {
    installed_rank: 44,
    version: '20261009074200',
    description: 'artifact template',
    type: 'SQL',
    script: 'V20261009074200__artifact_template.sql',
    checksum: -137792530,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 45 (2026-10-09): V20261009100200 (files derived from a Work capture
  // recording join the same capture without a slot); forty-five rows.
  assert.deepEqual(expected.rows[44], {
    installed_rank: 45,
    version: '20261009100200',
    description: 'work capture derived files',
    type: 'SQL',
    script: 'V20261009100200__work_capture_derived_files.sql',
    checksum: 1949272487,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 46 (2026-10-10): V20261010082913 (per-reader pins and folders for
  // chat threads); forty-six rows.
  assert.deepEqual(expected.rows[45], {
    installed_rank: 46,
    version: '20261010082913',
    description: 'chat thread pins and folders',
    type: 'SQL',
    script: 'V20261010082913__chat_thread_pins_and_folders.sql',
    checksum: -1835435319,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 47 (2026-10-10): V20261010174010 (partial covering index on the
  // content fingerprint of asset versions); forty-seven rows.
  assert.deepEqual(expected.rows[46], {
    installed_rank: 47,
    version: '20261010174010',
    description: 'asset content fingerprint index',
    type: 'SQL',
    script: 'V20261010174010__asset_content_fingerprint_index.sql',
    checksum: 888239278,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 48 (2026-10-10): V20261010181311 (partial covering index on assets
  // by tenant, owner and original filename); forty-eight rows.
  assert.deepEqual(expected.rows[47], {
    installed_rank: 48,
    version: '20261010181311',
    description: 'asset owner filename candidate index',
    type: 'SQL',
    script: 'V20261010181311__asset_owner_filename_candidate_index.sql',
    checksum: 579639867,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // Re-pinned for migration train 49 (2026-10-11): V20261011014852 (YouTube intelligence: source
  // revisions, batches, batch items, analysis pieces); forty-nine rows.
  assert.deepEqual(expected.rows[48], {
    installed_rank: 49,
    version: '20261011014852',
    description: 'youtube intelligence v1',
    type: 'SQL',
    script: 'V20261011014852__youtube_intelligence_v1.sql',
    checksum: 1085233225,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  // The post-cut Schema V1 line has one baseline row and the authorized M11 binding migration.
  // Its sealed history digest is updated only after the source-digest CHECK and migration role
  // have applied successfully in the disposable Schema V1 fixture.
  // The comments below record the pins before the fold.
  // Re-pinned for DAM read-path indexes (V20260930060000): two additive indexes, fifty-five rows.
  // Re-pinned for Task team-queue contract (V20260930040000): four Task columns, fifty-four rows.
  // Re-pinned for Board record comments (V20260930020000): one altered table, fifty-three rows.
  // Re-pinned for employee work delegation (V20260930010000): one new table, fifty-two rows.
  // Re-pinned for the DeepSeek price versions (V20260929043000): data only, fifty rows.
  // Re-pinned for plugin secrets (V20260929120000): one new table, fifty-one rows.
  // Pinned on purpose, and it moves whenever the migration set does — which is the point: a
  // changed migration must not slip through as an incidental digest update. Re-pinned when the
  // activity-intelligence migration narrowed its append-only trigger to UPDATE, again on
  // 2026-09-18 for the seven Contacts v2 migrations (two baseline rows plus seven, hence nine),
  // again the same day for the ACT-09 automation_graph OCC guard migration (nine plus one, hence
  // ten), again the same day for the E10 mailbox send-path migration
  // (V20260918060000__mailbox_send_path_foundation.sql, renumbered from V20260918050000 to avoid
  // a same-second version collision with the parallel ACT-09 migration; ten plus one, hence
  // eleven), again the same day for the ACT-15 decision_observation foundation migration (eleven
  // plus one, hence twelve), and again the same day for the E08 phase A agent_session_event
  // envelope migration (twelve plus one, hence thirteen), and again on 2026-09-19 for the
  // migration that restores the sara_app RLS policy on the seven tables a 2026-05-15 hardening
  // migration left with privileged_only alone (thirteen plus one, hence fourteen, #1112). Re-pinned
  // again after rebasing #1201's own sara_app RLS fix (agent_team_membership + team_routing, a
  // different pair of tables than #1112's seven, additive) onto that dev head — renumbered
  // V20260919074008 -> V20260919210000 to sort past the shared cluster's applied head, but content
  // unchanged; fourteen plus one, hence fifteen. Re-pinned once more for the object projection
  // identity-v2 repair (fifteen plus one, hence sixteen). Re-pinned on 2026-09-20 for the nine
  // Contacts end-to-end migrations, applied as one block in version order (outbound cancel and
  // reconciliation, employment history with its own primary flag, the timeline index, bulk trash
  // and restore, the additive list defaults, the channel-undo policies, the waiting assessor, the
  // contact groups, and the avatar handoff at purge): sixteen plus nine, hence twenty-five.
  // Re-pinned on 2026-09-21 for the additive Activity quality-attempt scope migration:
  // twenty-five plus one, hence twenty-six.
  // Re-pinned the same day for the ACT-03 agent_subprocess_budget_policy migration. It was
  // authored as V20260918221507 and could never have been applied at that version: Flyway runs
  // here with `-outOfOrder=false`, so a migration below the applied head is refused AND blocks
  // every later one as resolved-but-not-applied. Renumbered to V20260921011000 to sort past the
  // shared cluster's applied head V20260921005000; content unchanged apart from the seed row's
  // own provenance string, which named the migration by its old version. Twenty-six plus one,
  // hence twenty-seven.
  //
  // Re-pinned the same day for the three BRD3 migrations (E07), which hit the same
  // `-outOfOrder=false` refusal twice in one day. They were authored as V20260918165911/12/13,
  // renumbered once to V20260921010000/010100/010200 against the applied head measured that
  // morning (V20260921005000), and then overtaken while the pull request waited: ACT-03's
  // V20260921011000 landed on dev at 12:50 and put all three back below the head. Renumbered a
  // second time to V20260921190000/190100/190200. The order is not cosmetic — it is enforced by
  // foreign keys: slice 02 references `entity_type_definition` from slice 01, and slice 03
  // references `entity_field_definition` from slice 02. Content is unchanged apart from the
  // in-file cross-references that named the slices by their old versions. Twenty-seven plus
  // three, hence thirty.
  //
  // Re-pinned once more on the same day, for slice 02 only: its preflight now asks
  // `has_column_privilege` about the three `board_membership` columns the composite foreign key
  // references, instead of `has_table_privilege` about the table. That is not a cosmetic edit --
  // the privilege the cluster actually grants is column-scoped, and `has_table_privilege` answers
  // FALSE for a column-level grant, so the old check would have refused a correctly converged
  // database. The row count does not move; only slice 02's Flyway checksum does.
  //
  // Re-pinned once more, for slice 01 this time: its native-entity seed now lifts FORCE ROW LEVEL
  // SECURITY on `entity_type_definition` for the duration of the administrative write and restores
  // it immediately, the same bracket the file already uses for `public.tenant` and slices 2 and 3
  // already use elsewhere. The baseline ships that table already forced with a sara_app-only
  // policy, so the seed was refused with SQLSTATE 42501 on any target that has tenants -- which a
  // from-zero rehearsal never has. Row count unchanged at thirty; only slice 01's checksum moves.
  //
  // Seven, not eight, Contacts v2 migrations. V20260918000000__wiki_au7_compensation_actions.sql
  // is deliberately held out of this set — it extends the Atomic-Units-owned governed-action
  // vocabulary and its own header forbids merging it without that domain's review. The code that
  // would use those action names ships inert: no route exposes it and server.ts never registers
  // it. Adding it later moves both digests below again, which is the tripwire working as designed
  // rather than a nuisance.
  //
  // Re-pinned on 2026-09-24 for migration train 1: V20260924220000__board_query_epoch.sql, the
  // additive BRD4 per-tenant Board query epoch (one table, four functions, 25 triggers, one
  // backfill into the new table). Version allocated by the dev orchestrator strictly above the dev
  // head V20260921190200. Thirty plus one, hence thirty-one.
  //
  // Re-pinned the same day for PLAT-101 migration train 2, stacked in exact version order after
  // V20260924220000__board_query_epoch.sql: V20260924230000__plugin_platform_w1b_control_plane.sql
  // adds the six fixed public.plugin_* control-plane relations with deny-first ACLs, ENABLE/FORCE
  // RLS, direct tenant predicates, immutable content and installation bindings, tenant-scoped
  // release lineage, global catalog write authority, and append-only audit. Thirty-one plus one,
  // hence thirty-two.
  //
  // Re-pinned for migration train 4: V20260925000000__board_view_saved_config.sql adds the
  // tenant-qualified BRD5 saved-view configuration store, legacy Board backfill and creation
  // guard, membership-bound private ownership, forced RLS, and Board query epoch invalidation.
  // Thirty-two plus one, hence thirty-three.
  //
  // Re-pinned on 2026-09-25 for migration train 5, restacked in exact version order after
  // V20260925000000__board_view_saved_config.sql:
  // V20260925001000__agent_coordination_message_delivery.sql, the additive AR13 mailbox delivery
  // state (five columns, five delivery-state constraints, and two partial recovery indexes).
  // Thirty-three plus one, hence thirty-four.
  //
  // Re-pinned on 2026-09-25 for migration train 6, in exact version order after
  // V20260925001000__agent_coordination_message_delivery.sql: first
  // V20260925002000__board_value_revisions.sql, the additive monotonic value revisions on the two
  // BRD3 value tables (two columns, two checks, two trigger functions, four triggers, and four
  // trigger-only owner policies), then V20260925003000__agent_subprocess_late_result_ledger.sql,
  // the additive AR10-DRAIN append-only late post-cancellation result ledger (one new table with
  // forced tenant RLS, its append-only trigger, and a unique index on agent_subprocess_result as
  // the cancelled-winner foreign key target). Thirty-four plus two, hence thirty-six.
  //
  // Re-pinned on 2026-09-25 for migration train 7, in exact version order after
  // V20260925003000__agent_subprocess_late_result_ledger.sql:
  // V20260925010000__plugin_grants_epoch_settings.sql, the additive PLAT-106 plugin permission
  // approvals, grants and settings (three new tables with forced tenant RLS, the
  // plugin_installation.permission_epoch column with its check, eight invoker-rights functions
  // including plugin_effective_grants, and their guard and audit triggers). Thirty-six plus one,
  // hence thirty-seven.
  //
  // Re-pinned on 2026-09-26 for migration train 8, in exact version order after
  // V20260925010000__plugin_grants_epoch_settings.sql:
  // V20260925224500__board_primary_entity_type.sql, the Board primary entity type binding
  // (task_board.primary_entity_type_id with its tenant-composite foreign key and backfill,
  // task_board.version, the native Task type re-seed for tenants that lack it, the default-binding
  // and immutability triggers). Thirty-seven plus one, hence thirty-eight.
  //
  // Re-pinned on 2026-09-26 for migration train 9, in exact version order after
  // V20260925224500__board_primary_entity_type.sql:
  // V20260926183600__board_membership_statistics.sql, the additive extended statistics object
  // board_membership_tenant_board_stats_v1 (ndistinct, dependencies on tenant_id, board_id) and an
  // ANALYZE of board_membership, so the Board query base join is no longer estimated at half its
  // rows. Thirty-eight plus one, hence thirty-nine.
  //
  // Re-pinned on 2026-09-27 for migration train 10, in exact version order after
  // V20260926183600__board_membership_statistics.sql:
  // V20260927172600__board_membership_custom_entity_object_ref.sql admits active
  // tenant-qualified custom entity records to Board membership;
  // V20260927172648__board_native_contact_entity_type_v1.sql registers Contact
  // and its four native view fields. Thirty-nine plus two, hence forty-one.
  // Re-pinned on 2026-09-28 for migration train 11, in exact version order after
  // V20260927172648__board_native_contact_entity_type_v1.sql:
  // V20260928014710__board_contact_membership_validation_v1.sql admits Contact
  // only when its tenant-qualified object_ref and canonical person are live and
  // the person is not a merge-redirect source. Forty-one plus one, hence forty-two.
  // Re-pinned the same day for migration train 12, combined with 11 into one apply block in
  // version order: V20260928123112__board_custom_record_version.sql (additive record_version
  // CAS token) and V20260928140000__plugin_installation_migration_ledger.sql (plugin M9 ledger).
  // Forty-two plus two, hence forty-four. Re-pinned 2026-09-28 for PPW train 13: artifact
  // identity (instance+revision), output/relation and render-operation add three, hence forty-seven.
  // Re-pinned on Q19 for Board M10 train 14: V20260928200000__board_view_calendar_timeline.sql
  // extends the saved-view type constraint for calendar and timeline; forty-seven plus one,
  // hence forty-eight.
  // Re-pinned for AR14-RESP train 15: V20260929001000__task_responsibility_mandate.sql
  // adds one versioned task-scoped responsibility table; forty-eight plus one, hence forty-nine.
  // Re-pinned for V20261001010000__log_partitions_precreate_through_2028.sql (month-rollover
  // audit outage 2026-10-01); fifty-seven plus one, hence fifty-eight.
  // Re-pinned for V20261004073000__atomic_unit_au8_readiness.sql; fifty-eight plus one, hence fifty-nine.
  // Re-pinned for V20261005010000 + V20261005010100 (contacts canonical M1 satellite tables, M2
  // contact table; decision E7b (ii)); fifty-nine plus two, hence
  // sixty-one.
  // Re-pinned for V20261005020000__chat_transcript_source_revision.sql (AR04); sixty-one plus one,
  // hence sixty-two (migration train 2026-10-05: AU8 + contact-canonical-C + AR04).
  // Re-pinned for migration train 49 (V20261011014852); forty-nine history rows.
  // From migration train 51, no re-pins are needed: the first 50 rows are frozen.
  // Re-pinned for migration train 48 (V20261010181311); forty-eight history rows.
  // Re-pinned for migration train 47 (V20261010174010); forty-seven history rows.
  // Re-pinned for migration train 46 (V20261010082913); forty-six history rows.
  // Re-pinned for migration train 45 (V20261009100200); forty-five history rows.
  // Re-pinned for migration train 44 (V20261009074200); forty-four history rows.
  // Re-pinned for migration train 43 (V20261009000000); forty-three history rows.
  // Re-pinned for migration train 42 (V20261008235959); forty-two history rows.
  // Re-pinned for migration train 41 (V20261008235958); forty-one history rows.
  // Re-pinned for migration train 40 (V20261008235957); forty history rows.
  // Re-pinned for migration train 39 (V20261008235955, V20261008235956); thirty-nine history rows.
  // Re-pinned for migration train 38 (V20261008235930, V20261008235945, V20261008235946,
  // V20261008235950); thirty-seven history rows.
  // Re-pinned for migration train 37 (V20261008235900); thirty-three history rows.
  // Re-pinned for migration train 36 (V20261008235800); thirty-two history rows.
  // Re-pinned for migration train 35 (V20261008235700); thirty-one history rows.
  // Re-pinned for migration train 34 (V20261008235600); thirty history rows.
  // Re-pinned for migration train 33 (V20261008235500); twenty-nine history rows.
  // Re-pinned for migration train 32 (V20261008235300, V20261008235400); twenty-eight history rows.
  // Re-pinned for migration train 31 (V20261008235200); twenty-six history rows.
  // Re-pinned for migration train 30 (V20261008235100); twenty-five history rows.
  // Re-pinned for migration train 29 (V20261008235000); twenty-four history rows.
  // Re-pinned for migration train 28 (V20261008234000); twenty-three history rows.
  // Re-pinned for migration train 27 (V20261008233000); twenty-two history rows.
  // Re-pinned for migration train 26 (V20261008232000); twenty-one history rows.
  // Re-pinned for migration train 25 (V20261008230000 + V20261008231000); twenty history rows.
  // Re-pinned for migration train 24 (V20261008210000 + V20261008220000); eighteen history rows.
  // Re-pinned for migration train 23 (V20261008200000); sixteen history rows.
  // Re-pinned for migration train 22 (V20261008190000); fifteen history rows.
  // Re-pinned for migration train 21 (V20261008180000 + V20261008181000); fourteen history rows.
  // Re-pinned for migration train 20 (V20261008170000); twelve history rows.
  // Re-pinned for migration train 19 (V20261008120000 + V20261008140000 + V20261008150000); eleven
  // history rows.
  // Re-pinned for migration train 18 (V20261008100000 + V20261008101000 + V20261008110000); eight
  // history rows.
  // Re-pinned for migration train 17 (V20261007110000 + V20261007120000); five history rows.
  // Re-pinned for V20261007091000__email_search_attachment_filename.sql (migration train 16,
  // 2026-10-07: Board M11 manifest install + attachment filename search); three history rows.
  assert.equal(
    computeFlywayHistorySha256(expected.rows.slice(0, 50)),
    'ff73957e04a9a7a10390676c0e0e3f6b4957b28ef806b32220d8b6b6743a3aa0'
  )
  assert.deepEqual(Object.keys(expected.rows[0]), [
    'installed_rank',
    'version',
    'description',
    'type',
    'script',
    'checksum',
    'installed_by',
    'success',
  ])
  assert.equal(computeFlywayHistorySha256(expected.rows), expected.flywayHistorySha256)
  assert.match(expected.migrationSetSha256, /^[0-9a-f]{64}$/u)
})

test('Flyway checksum and expected history are derived from canonical migration bytes', async (context) => {
  assert.equal(computeFlywayChecksum(Buffer.from('abc')), 891568578)
  assert.equal(computeFlywayChecksum(Buffer.from('\uFEFFa\r\nb\n')), -1635563411)

  const root = await mkdtemp(join(tmpdir(), 'sara-flyway-history-'))
  context.after(() => rm(root, { force: true, recursive: true }))
  const directory = join(root, 'database/migrations')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'README.md'), '# Active migrations\n')
  const migration = join(directory, 'V20260912000001__add_widget.sql')
  await writeFile(migration, '\uFEFFSELECT 1;\r\n')

  const first = deriveExpectedFlywayHistory(root)
  assert.equal(first.rows.length, 2)
  assert.deepEqual(first.rows[1], {
    checksum: 78787420,
    description: 'add widget',
    installed_by: 'sara_migration_admin',
    installed_rank: 2,
    script: 'V20260912000001__add_widget.sql',
    success: true,
    type: 'SQL',
    version: '20260912000001',
  })

  const artifactDirectory = join(root, 'scripts/db-v1')
  await mkdir(artifactDirectory, { recursive: true })
  await writeFile(
    join(artifactDirectory, 'expected-history.generated.json'),
    `${JSON.stringify(expectedFlywayHistoryArtifact(first), null, 2)}\n`
  )
  assert.deepEqual(loadExpectedFlywayHistory(root).rows, first.rows)

  await writeFile(migration, 'SELECT 2;\n')
  const changed = deriveExpectedFlywayHistory(root)
  assert.notEqual(changed.rows[1].checksum, first.rows[1].checksum)
  assert.notEqual(changed.flywayHistorySha256, first.flywayHistorySha256)
  assert.notEqual(changed.migrationSetSha256, first.migrationSetSha256)
  assert.throws(() => loadExpectedFlywayHistory(root), /EXPECTED_HISTORY_ARTIFACT_DRIFT/u)
})

test('adoption states have one fail-closed route and never replay a committed upgrade', () => {
  assert.equal(adoptionRoute('apply_candidate'), 'apply-upgrade')
  assert.equal(adoptionRoute('verification_candidate'), 'finalizer-only')
  assert.equal(adoptionRoute('marker_present_requires_validation'), 'validate-only')
  assert.throws(() => adoptionRoute('inconsistent'), /INCONSISTENT_ADOPTION_STATE/u)
  assert.throws(() => adoptionRoute('caller-invented'), /INVALID_ADOPTION_STATE/u)
})

test('release identity allows only known root metadata and binds exact adoption inputs', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'sara-db-v1-release-'))
  context.after(() => rm(root, { force: true, recursive: true }))
  const commit = 'd'.repeat(40)
  const run = (_executable, args) => {
    if (args.includes('--show-toplevel')) return `${root}\n`
    if (args.includes('--verify')) return `${commit}\n`
    if (args.includes('status')) return ''
    throw new Error('unexpected git invocation')
  }
  assert.equal(resolveRepositoryReleaseCommit({ rootPath: root, run }), commit)
  assert.equal(
    resolveRepositoryReleaseCommit({
      rootPath: root,
      run: (...args) => {
        if (args[1].includes('status')) {
          return '?? .sara-release.json\0?? .sara-core-runtime-env.json\0'
        }
        return run(...args)
      },
    }),
    commit
  )
  assert.throws(
    () =>
      resolveRepositoryReleaseCommit({
        rootPath: root,
        run: (...args) => {
          if (args[1].includes('status')) return ' M scripts/db-v1/lib.mjs\0'
          return run(...args)
        },
      }),
    /RELEASE_IDENTITY_REQUIRED/u
  )
  for (const status of [
    '?? database/migrations/V20260912000001__unreviewed.sql\0',
    '?? scripts/db-v1/unreviewed.mjs\0',
    '?? .sara-operator-authored.json\0',
  ]) {
    assert.throws(
      () =>
        resolveRepositoryReleaseCommit({
          rootPath: root,
          run: (...args) => {
            if (args[1].includes('status')) return status
            return run(...args)
          },
        }),
      /RELEASE_IDENTITY_REQUIRED/u
    )
  }

  const manifest = { packageSha256: 'a'.repeat(64) }
  const cutover = {
    manifest: {
      operational_files: [
        { path: 'database/cutover/schema-v1/upgrade.sql', sha256: 'c'.repeat(64) },
      ],
      sha256: 'b'.repeat(64),
    },
  }
  const releaseBinding = schemaV1AdoptionReleaseBinding({
    cutover,
    manifest,
    releaseCommitSha: commit,
  })
  const target = parseTargetConfiguration(targetEnvironment())
  const evidence = {
    comparison_contract: 'tables_exact',
    database: target.expectedDatabase,
    database_oid: target.expectedDatabaseOid,
    schema: 'sara.schema-v1-data-evidence.v1',
    system_identifier: target.expectedSystemIdentifier,
    tables: [],
  }
  const document = buildAdoptionDataEvidenceDocument({ evidence, releaseBinding, target })
  assert.equal(validateAdoptionDataEvidenceDocument({ document, releaseBinding, target }), evidence)
  assert.throws(
    () =>
      validateAdoptionDataEvidenceDocument({
        document: {
          ...document,
          release: { ...document.release, cutover_upgrade_sha256: 'e'.repeat(64) },
        },
        releaseBinding,
        target,
      }),
    /INVALID_ADOPTION_EVIDENCE/u
  )
})

test('writer-pause evidence requires exact inventory and a continuous controller fence', () => {
  const target = parseTargetConfiguration(
    targetEnvironment({
      SARA_DB_V1_DATABASE_URL:
        'postgresql://supabase_admin:s3cr%3Aet@127.0.0.1:25432/sara_v1?sslmode=disable',
      SARA_DB_V1_EXPECT_ROLE: 'supabase_admin',
      SARA_DB_V1_TARGET_CLASS: 'shared',
    })
  )
  const releaseBinding = {
    baseline_package_sha256: 'a'.repeat(64),
    cutover_manifest_sha256: 'b'.repeat(64),
    cutover_upgrade_sha256: 'c'.repeat(64),
    producer_git_commit_sha: 'd'.repeat(40),
  }
  const deploymentLock = {
    device: '42',
    holder_kind: 'schema-v1-runtime-controller',
    holder_pid: '1234',
    holder_start_time_ticks: '5678',
    inode: '314159',
    path: '/run/sara-deploy/global.lock',
    schema: 'sara.schema-v1-deployment-lock.v1',
  }
  const unsigned = {
    all_writers_paused: true,
    captured_at: '2026-09-12T18:00:00.000Z',
    controller_attestation: seal({
      attested_at: '2026-09-12T18:00:00.000Z',
      authority: 'governed-runtime-controller',
      continuous_fence: true,
      deployment_lock: deploymentLock,
      fence_engaged_at: '2026-09-12T17:59:50.000Z',
      fence_expires_at: '2026-09-12T18:10:00.000Z',
      inventory_sha256: SHARED_ADOPTION_WRITER_INVENTORY_SHA256,
      operation: 'pause-schema-v1-writers-and-ingress',
      reconnect_blocked: true,
      release: releaseBinding,
      schema: 'sara.schema-v1-runtime-controller-pause.v1',
      target: {
        database: target.expectedDatabase,
        database_oid: target.expectedDatabaseOid,
        host: target.host,
        port: target.port,
        system_identifier: target.expectedSystemIdentifier,
      },
      transaction_id: 'e'.repeat(64),
    }),
    expires_at: '2026-09-12T18:10:00.000Z',
    observations: SHARED_ADOPTION_WRITERS.map((writer) => ({
      controller_transaction_id: 'e'.repeat(64),
      observed_at: '2026-09-12T17:59:59.000Z',
      reconnect_blocked: true,
      source: 'governed-runtime-controller',
      state: 'paused',
      writer,
    })),
    release: releaseBinding,
    schema: 'sara.schema-v1-writer-pause-evidence.v1',
    target: {
      database: target.expectedDatabase,
      database_oid: target.expectedDatabaseOid,
      host: target.host,
      port: target.port,
      system_identifier: target.expectedSystemIdentifier,
    },
  }
  const evidence = seal(unsigned)
  assert.deepEqual(
    validateWriterPauseEvidence({
      document: evidence,
      now: new Date('2026-09-12T18:05:00.000Z'),
      releaseBinding,
      target,
    }).writers,
    [...SHARED_ADOPTION_WRITERS]
  )
  assert.throws(
    () =>
      validateWriterPauseEvidence({
        document: seal({ ...unsigned, observations: unsigned.observations.slice(1) }),
        now: new Date('2026-09-12T18:05:00.000Z'),
        releaseBinding,
        target,
      }),
    /INVALID_ADOPTION_EVIDENCE/u
  )
  assert.throws(
    () =>
      validateWriterPauseEvidence({
        document: seal({
          ...unsigned,
          observations: unsigned.observations.map((row, index) =>
            index === 0 ? { ...row, writer: 'caller-invented-writer' } : row
          ),
        }),
        now: new Date('2026-09-12T18:05:00.000Z'),
        releaseBinding,
        target,
      }),
    /INVALID_ADOPTION_EVIDENCE/u
  )
  assert.throws(
    () =>
      validateWriterPauseEvidence({
        document: seal({
          ...unsigned,
          observations: unsigned.observations.map((row, index) =>
            index === 0 ? { ...row, reconnect_blocked: false } : row
          ),
        }),
        now: new Date('2026-09-12T18:05:00.000Z'),
        releaseBinding,
        target,
      }),
    /INVALID_ADOPTION_EVIDENCE/u
  )
  assert.throws(
    () =>
      validateWriterPauseEvidence({
        document: evidence,
        now: new Date('2026-09-12T18:11:00.000Z'),
        releaseBinding,
        target,
      }),
    /INVALID_ADOPTION_EVIDENCE/u
  )
  assert.throws(
    () =>
      validateWriterPauseEvidence({
        document: seal({
          ...unsigned,
          controller_attestation: reseal({
            ...unsigned.controller_attestation,
            fence_engaged_at: '2026-09-12T18:00:01.000Z',
          }),
        }),
        now: new Date('2026-09-12T18:05:00.000Z'),
        releaseBinding,
        target,
      }),
    /INVALID_ADOPTION_EVIDENCE/u
  )
  assert.throws(
    () =>
      validateWriterPauseEvidence({
        document: seal({
          ...unsigned,
          observations: unsigned.observations.map((row, index) =>
            index === 0 ? { ...row, controller_transaction_id: 'f'.repeat(64) } : row
          ),
        }),
        now: new Date('2026-09-12T18:05:00.000Z'),
        releaseBinding,
        target,
      }),
    /INVALID_ADOPTION_EVIDENCE/u
  )
  assert.throws(
    () =>
      validateWriterPauseEvidence({
        document: seal({
          ...unsigned,
          observations: unsigned.observations.map((row, index) =>
            index === 0 ? { ...row, observed_at: '2026-09-12T17:59:49.000Z' } : row
          ),
        }),
        now: new Date('2026-09-12T18:05:00.000Z'),
        releaseBinding,
        target,
      }),
    /INVALID_ADOPTION_EVIDENCE/u
  )
})

test('shared adoption requires release-bound restore proof and pause before snapshot', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'sara-db-v1-adoption-'))
  context.after(() => rm(directory, { force: true, recursive: true }))
  const target = parseTargetConfiguration(
    targetEnvironment({
      SARA_DB_V1_DATABASE_URL:
        'postgresql://supabase_admin:s3cr%3Aet@127.0.0.1:25432/sara_v1?sslmode=disable',
      SARA_DB_V1_EXPECT_ROLE: 'supabase_admin',
      SARA_DB_V1_TARGET_CLASS: 'shared',
    })
  )
  const manifest = {
    packageSha256: 'a'.repeat(64),
    postgresImage: {
      digest: `sha256:${'c'.repeat(64)}`,
    },
  }
  const releaseBinding = {
    baseline_package_sha256: manifest.packageSha256,
    cutover_manifest_sha256: 'b'.repeat(64),
    cutover_upgrade_sha256: 'c'.repeat(64),
    producer_git_commit_sha: 'd'.repeat(40),
  }
  const approvalToken = expectedAdoptAuthorization({ releaseBinding, target })
  const dumpPath = join(directory, 'database.dump')
  const dump = Buffer.from('real-retained-dump-bytes')
  await writeFile(dumpPath, dump, { mode: 0o600 })
  const restore = seal({
    artifact: { sha256: sha256(dump) },
    bindings: releaseBinding,
    passed: true,
    restored: {
      database_name: 'sara_test_restore_v1',
      database_oid: target.expectedDatabaseOid,
      system_identifier: '8999999999999999999',
    },
    schema: 'sara.db-restore-proof.schema-v1.v1',
    source: {
      database_name: target.expectedDatabase,
      database_oid: target.expectedDatabaseOid,
      system_identifier: target.expectedSystemIdentifier,
    },
  })
  const proofPath = join(directory, 'restore-proof.json')
  const proofBytes = Buffer.from(`${JSON.stringify(restore)}\n`)
  await writeFile(proofPath, proofBytes, { mode: 0o600 })
  const evidence = seal({
    ...releaseBinding,
    approval_token_sha256: sha256(approvalToken),
    backup: {
      artifact_path: dumpPath,
      bytes: dump.length,
      sha256: sha256(dump),
      snapshot_completed_at: '2026-09-12T17:59:00.000Z',
      snapshot_started_at: '2026-09-12T17:58:00.000Z',
    },
    captured_at: '2026-09-12T18:00:00.000Z',
    restore_proof: {
      content_sha256: restore.sha256,
      report_path: proofPath,
      report_sha256: sha256(proofBytes),
    },
    schema: 'sara.db-backup-evidence.schema-v1.v1',
    target: {
      database_name: target.expectedDatabase,
      database_oid: target.expectedDatabaseOid,
      host: target.host,
      port: target.port,
      role_name: 'postgres',
      system_identifier: target.expectedSystemIdentifier,
    },
    toolchain: {
      image_digest: `public.ecr.aws/supabase/postgres@sha256:${'c'.repeat(64)}`,
    },
  })
  const validateBackupSnapshot = ({
    document = evidence,
    dumpBytes = dump,
    observation,
    restoreProofBytes = proofBytes,
  } = {}) =>
    __testOnlyValidateBackupEvidenceDocumentWithSnapshot({
      approvalToken,
      document,
      manifest,
      now: new Date('2026-09-12T18:05:00.000Z'),
      observation:
        observation ??
        backupObservation({ dump: dumpBytes, dumpPath, proofBytes: restoreProofBytes, proofPath }),
      releaseBinding,
      target,
    })

  await context.test(
    'production wrapper observes real lstat/fstat metadata by default',
    async () => {
      const actualUid = (await lstat(dumpPath)).uid
      const validation = () =>
        validateBackupEvidenceDocument({
          approvalToken,
          document: evidence,
          manifest,
          now: new Date('2026-09-12T18:05:00.000Z'),
          releaseBinding,
          target,
        })
      if (actualUid === 0) {
        await assert.doesNotReject(validation)
      } else {
        await assert.rejects(
          validation,
          new RegExp(`backup artifact owner uid differs \\(expected 0, actual ${actualUid}\\)`, 'u')
        )
      }
    }
  )
  await assert.doesNotReject(() => validateBackupSnapshot())
  // Die Quellrollenmenge muss dieselbe sein, die der Backup-Erzeuger zulaesst. Auf einem Ziel,
  // auf dem postgres kein Superuser ist, entsteht die gueltige Evidenz zwingend unter
  // supabase_admin; ein engerer Pruefer hier wuerde sie unannehmbar machen.
  const withSourceRole = (roleName) => {
    const { sha256: unusedDigest, ...unsigned } = evidence
    return seal({ ...unsigned, target: { ...unsigned.target, role_name: roleName } })
  }
  await assert.doesNotReject(() =>
    validateBackupSnapshot({ document: withSourceRole('supabase_admin') })
  )
  await assert.rejects(
    () => validateBackupSnapshot({ document: withSourceRole('sara_app') }),
    /backup evidence target, authority, or toolchain differs/u
  )
  const secureObservation = backupObservation({ dump, dumpPath, proofBytes, proofPath })
  for (const [phase, replacement, expectedError] of [
    ['pathMetadata', { isSymbolicLink: true }, /backup artifact symbolic link differs/u],
    ['pathMetadata', { isFile: false }, /backup artifact regular file differs/u],
    ['pathMetadata', { uid: 1001 }, /backup artifact owner uid differs/u],
    ['pathMetadata', { gid: 1001 }, /backup artifact owner gid differs/u],
    ['pathMetadata', { nlink: 2 }, /backup artifact link count differs/u],
    ['pathMetadata', { mode: 0o644 }, /backup artifact mode differs/u],
    ['descriptorBefore', { uid: 1001 }, /backup artifact opened descriptor owner uid differs/u],
    ['descriptorAfter', { inode: '271828' }, /backup artifact inode changed/u],
  ]) {
    await assert.rejects(
      () =>
        validateBackupSnapshot({
          observation: replaceObservedMetadata(
            secureObservation,
            'backupArtifact',
            phase,
            replacement
          ),
        }),
      expectedError
    )
  }
  const controllerTransactionId = 'e'.repeat(64)
  const deploymentLock = {
    device: '42',
    holder_kind: 'schema-v1-runtime-controller',
    holder_pid: '1234',
    holder_start_time_ticks: '5678',
    inode: '314159',
    path: '/run/sara-deploy/global.lock',
    schema: 'sara.schema-v1-deployment-lock.v1',
  }
  const writerPause = seal({
    all_writers_paused: true,
    captured_at: '2026-09-12T17:57:00.000Z',
    controller_attestation: seal({
      attested_at: '2026-09-12T17:57:00.000Z',
      authority: 'governed-runtime-controller',
      continuous_fence: true,
      deployment_lock: deploymentLock,
      fence_engaged_at: '2026-09-12T17:55:00.000Z',
      fence_expires_at: '2026-09-12T18:10:00.000Z',
      inventory_sha256: SHARED_ADOPTION_WRITER_INVENTORY_SHA256,
      operation: 'pause-schema-v1-writers-and-ingress',
      reconnect_blocked: true,
      release: releaseBinding,
      schema: 'sara.schema-v1-runtime-controller-pause.v1',
      target: {
        database: target.expectedDatabase,
        database_oid: target.expectedDatabaseOid,
        host: target.host,
        port: target.port,
        system_identifier: target.expectedSystemIdentifier,
      },
      transaction_id: controllerTransactionId,
    }),
    expires_at: '2026-09-12T18:10:00.000Z',
    observations: SHARED_ADOPTION_WRITERS.map((writer) => ({
      controller_transaction_id: controllerTransactionId,
      observed_at: '2026-09-12T17:56:00.000Z',
      reconnect_blocked: true,
      source: 'governed-runtime-controller',
      state: 'paused',
      writer,
    })),
    release: releaseBinding,
    schema: 'sara.schema-v1-writer-pause-evidence.v1',
    target: {
      database: target.expectedDatabase,
      database_oid: target.expectedDatabaseOid,
      host: target.host,
      port: target.port,
      system_identifier: target.expectedSystemIdentifier,
    },
  })
  const backupEvidencePath = join(directory, 'backup-evidence.json')
  const writerPausePath = join(directory, 'writer-pause-evidence.json')
  const backupEvidenceBytes = Buffer.from(`${JSON.stringify(evidence)}\n`)
  const writerPauseBytes = Buffer.from(`${JSON.stringify(writerPause)}\n`)
  await writeFile(backupEvidencePath, backupEvidenceBytes, { mode: 0o600 })
  await writeFile(writerPausePath, writerPauseBytes, { mode: 0o600 })
  const evidenceEnvironment = {
    SARA_DB_V1_ADOPT_AUTHORIZATION: approvalToken,
    SARA_DB_V1_BACKUP_EVIDENCE_FILE_SHA256: sha256(backupEvidenceBytes),
    SARA_DB_V1_BACKUP_EVIDENCE_PATH: backupEvidencePath,
    SARA_DB_V1_WRITER_PAUSE_EVIDENCE_FILE_SHA256: sha256(writerPauseBytes),
    SARA_DB_V1_WRITER_PAUSE_EVIDENCE_PATH: writerPausePath,
  }
  await context.test(
    'privileged loader validates root:root mode-0600 evidence and pause ordering',
    {
      skip:
        process.getuid?.() === 0 ? false : 'requires the privileged db-forward execution boundary',
    },
    async () => {
      await assert.doesNotReject(() =>
        loadSharedAdoptionEvidence({
          environment: evidenceEnvironment,
          manifest,
          now: new Date('2026-09-12T18:05:00.000Z'),
          releaseBinding,
          target,
        })
      )
      const lateWriterPause = seal({
        ...writerPause,
        captured_at: '2026-09-12T17:58:30.000Z',
        controller_attestation: reseal({
          ...writerPause.controller_attestation,
          attested_at: '2026-09-12T17:58:30.000Z',
        }),
        observations: writerPause.observations.map((row) => ({
          ...row,
          observed_at: '2026-09-12T17:58:15.000Z',
        })),
      })
      const lateWriterPauseBytes = Buffer.from(`${JSON.stringify(lateWriterPause)}\n`)
      await writeFile(writerPausePath, lateWriterPauseBytes, { mode: 0o600 })
      await assert.rejects(
        () =>
          loadSharedAdoptionEvidence({
            environment: {
              ...evidenceEnvironment,
              SARA_DB_V1_WRITER_PAUSE_EVIDENCE_FILE_SHA256: sha256(lateWriterPauseBytes),
            },
            manifest,
            now: new Date('2026-09-12T18:05:00.000Z'),
            releaseBinding,
            target,
          }),
        /INVALID_ADOPTION_EVIDENCE/u
      )
    }
  )
  const { sha256: _evidenceSha256, ...unsignedEvidence } = evidence
  for (const field of Object.keys(releaseBinding)) {
    await assert.rejects(
      () =>
        validateBackupSnapshot({
          document: seal({
            ...unsignedEvidence,
            [field]: 'e'.repeat(field.endsWith('commit_sha') ? 40 : 64),
          }),
        }),
      /INVALID_ADOPTION_EVIDENCE/u
    )
  }
  const { sha256: _restoreSha256, ...unsignedRestore } = restore
  const tamperedRestore = seal({
    ...unsignedRestore,
    bindings: { ...restore.bindings, cutover_upgrade_sha256: 'e'.repeat(64) },
  })
  const tamperedProofBytes = Buffer.from(`${JSON.stringify(tamperedRestore)}\n`)
  await writeFile(proofPath, tamperedProofBytes, { mode: 0o600 })
  await assert.rejects(
    () =>
      validateBackupSnapshot({
        document: seal({
          ...unsignedEvidence,
          restore_proof: {
            ...unsignedEvidence.restore_proof,
            content_sha256: tamperedRestore.sha256,
            report_sha256: sha256(tamperedProofBytes),
          },
        }),
        restoreProofBytes: tamperedProofBytes,
      }),
    /INVALID_ADOPTION_EVIDENCE/u
  )
  await writeFile(proofPath, proofBytes, { mode: 0o600 })
  const undersizedDump = Buffer.from('short')
  await writeFile(dumpPath, undersizedDump, { mode: 0o600 })
  await assert.rejects(
    () => validateBackupSnapshot({ dumpBytes: undersizedDump }),
    /backup artifact size differs \(expected 24, actual 5\)/u
  )
  const tamperedDump = Buffer.from('tampered-retained-dump!!')
  await writeFile(dumpPath, tamperedDump, { mode: 0o600 })
  await assert.rejects(
    () => validateBackupSnapshot({ dumpBytes: tamperedDump }),
    /backup artifact digest differs \(expected [0-9a-f]{64}, actual [0-9a-f]{64}\)/u
  )
  await assert.rejects(
    () =>
      loadSharedAdoptionEvidence({
        environment: {
          SARA_DB_V1_ADOPT_AUTHORIZATION: approvalToken,
          SARA_DB_V1_BACKUP_RESTORE_PROOF_SHA256: 'a'.repeat(64),
          SARA_DB_V1_WRITE_PAUSE_PROOF_SHA256: 'b'.repeat(64),
        },
        manifest,
        now: new Date('2026-09-12T18:05:00.000Z'),
        releaseBinding,
        target,
      }),
    /MISSING_ENV/u
  )
})

test('invalid target configuration never includes the supplied URL in errors', () => {
  const secret = 'do-not-print-this'
  assert.throws(
    () =>
      parseTargetConfiguration(
        targetEnvironment({ SARA_DB_V1_DATABASE_URL: `https://user:${secret}@example.test/db` })
      ),
    (error) =>
      error instanceof DbV1Error &&
      error.code === 'INVALID_DATABASE_URL' &&
      !error.message.includes(secret)
  )
})
