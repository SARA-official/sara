import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

import { Pool } from 'pg'

const TEST_IDENTITY = 'sara-local-postgres-test-v1'
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ACTOR_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'

interface ProcessResult {
  mode: string
  token_digest?: string
  rejected_code?: string
  digest_matches?: boolean
  reveal_events?: number
  cross_tenant_matches?: number
  plaintext_persisted?: boolean
}

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

function writeKeyRing(path: string, activeKey: string, legacyKey: string): void {
  writeFileSync(
    path,
    `${JSON.stringify({
      active: 'proof-v2',
      legacy: 'proof-v1',
      keys: {
        'proof-v2': activeKey,
        'proof-v1': legacyKey,
      },
    })}\n`,
    { encoding: 'utf8', mode: 0o600 }
  )
}

function runProcess(input: {
  mode: ProcessResult['mode']
  databaseUrl: string
  keyRingPath: string
  operationId: string
  resultPath: string
  tokenDigest?: string
}): ProcessResult {
  const childEnvironment = { ...process.env }
  delete childEnvironment.ENCRYPTION_KEY
  delete childEnvironment.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE
  Object.assign(childEnvironment, {
    NODE_ENV: 'production',
    DATABASE_URL: input.databaseUrl,
    GENERAL_ENCRYPTION_KEYRING_FILE: input.keyRingPath,
    SARA_INTEGRATION_TESTS: '1',
    SARA_BOOTSTRAP_PROOF_TENANT_ID: TENANT_ID,
    SARA_BOOTSTRAP_PROOF_OPERATION_ID: input.operationId,
    SARA_BOOTSTRAP_PROOF_RESULT_FILE: input.resultPath,
  })
  if (input.tokenDigest) {
    childEnvironment.SARA_BOOTSTRAP_PROOF_TOKEN_DIGEST = input.tokenDigest
  } else {
    delete childEnvironment.SARA_BOOTSTRAP_PROOF_TOKEN_DIGEST
  }

  const child = spawnSync(
    'pnpm',
    [
      'exec',
      'tsx',
      resolve(process.cwd(), 'scripts/test-db/bootstrap-encryption-process.ts'),
      input.mode,
    ],
    {
      cwd: process.cwd(),
      env: childEnvironment,
      encoding: 'utf8',
      timeout: 60_000,
    }
  )
  if (child.error) throw child.error
  if (child.status !== 0) {
    throw new Error(
      `${input.mode} process failed (${child.status}): ${child.stderr.trim() || child.stdout.trim()}`
    )
  }
  return JSON.parse(readFileSync(input.resultPath, 'utf8')) as ProcessResult
}

async function main(): Promise<void> {
  if (process.env.SARA_INTEGRATION_TESTS !== '1') {
    throw new Error('bootstrap encryption proof requires the isolated test-database lifecycle')
  }
  const databaseUrl = requiredEnvironment('TEST_DATABASE_URL')
  const parsedDatabaseUrl = new URL(databaseUrl)
  if (
    parsedDatabaseUrl.hostname !== '127.0.0.1' ||
    parsedDatabaseUrl.port !== '25432' ||
    !/^\/sara_test_(?:run|rehearsal)_[a-z0-9_]+$/.test(parsedDatabaseUrl.pathname)
  ) {
    throw new Error('bootstrap encryption proof refuses a non-isolated database URL')
  }

  const temporaryRoot = mkdtempSync(`${tmpdir()}/sara-bootstrap-encryption-`)
  const correctKeyRing = resolve(temporaryRoot, 'correct-keyring.json')
  const wrongKeyRing = resolve(temporaryRoot, 'wrong-keyring.json')
  const writerResultPath = resolve(temporaryRoot, 'writer.json')
  const wrongKeyResultPath = resolve(temporaryRoot, 'wrong-key-reader.json')
  const readerResultPath = resolve(temporaryRoot, 'reader.json')
  const operationId = randomUUID()
  const pool = new Pool({ connectionString: databaseUrl, max: 2 })

  writeKeyRing(
    correctKeyRing,
    `proof-active-${randomBytes(32).toString('hex')}`,
    `proof-legacy-${randomBytes(32).toString('hex')}`
  )
  writeKeyRing(
    wrongKeyRing,
    `wrong-active-${randomBytes(32).toString('hex')}`,
    `wrong-legacy-${randomBytes(32).toString('hex')}`
  )

  try {
    const identity = await pool.query<{ identity: string }>(
      'SELECT identity FROM public.sara_test_server_identity WHERE singleton IS TRUE'
    )
    if (identity.rows[0]?.identity !== TEST_IDENTITY) {
      throw new Error('isolated test-server identity is missing')
    }

    await pool.query(
      `INSERT INTO public.tenant_bootstrap_operation (
         id, idempotency_key, request_hash, actor_user_id, reason, request_id,
         tenant_id, tenant_name, owner_email, owner_role, status, current_step,
         steps_json, completed_at
       ) VALUES (
         $1::uuid, $2::uuid, $3, $4::uuid, $5, $6,
         $7::uuid, $8, $9, 'admin', 'succeeded', 'complete',
         '{}'::jsonb, NOW()
       )`,
      [
        operationId,
        randomUUID(),
        randomBytes(32).toString('hex'),
        ACTOR_ID,
        'Cross-process bootstrap encryption proof',
        'isolated-bootstrap-encryption-setup',
        TENANT_ID,
        'SARA Synthetic Alpha',
        'bootstrap-owner@test.example.com',
      ]
    )

    const writer = runProcess({
      mode: 'writer',
      databaseUrl,
      keyRingPath: correctKeyRing,
      operationId,
      resultPath: writerResultPath,
    })
    if (!writer.token_digest || writer.plaintext_persisted !== false) {
      throw new Error('writer process did not return redacted encryption evidence')
    }

    const wrongKeyReader = runProcess({
      mode: 'wrong-key-reader',
      databaseUrl,
      keyRingPath: wrongKeyRing,
      operationId,
      resultPath: wrongKeyResultPath,
      tokenDigest: writer.token_digest,
    })
    if (wrongKeyReader.rejected_code !== 'INVITATION_DECRYPT_FAILED') {
      throw new Error('wrong-key process did not produce the expected closed failure')
    }
    const unchangedAfterWrongKey = await pool.query<{
      invitation_claimed_at: Date | null
      reveal_events: string
    }>(
      `SELECT op.invitation_claimed_at,
              (
                SELECT COUNT(*)::text
                  FROM public.tenant_bootstrap_operation_event event
                 WHERE event.operation_id = op.id
                   AND event.event_type = 'invitation_revealed'
              ) AS reveal_events
         FROM public.tenant_bootstrap_operation op
        WHERE op.id = $1::uuid`,
      [operationId]
    )
    if (
      unchangedAfterWrongKey.rows[0]?.invitation_claimed_at !== null ||
      unchangedAfterWrongKey.rows[0]?.reveal_events !== '0'
    ) {
      throw new Error('wrong-key reveal mutated durable invitation state')
    }

    const reader = runProcess({
      mode: 'reader',
      databaseUrl,
      keyRingPath: correctKeyRing,
      operationId,
      resultPath: readerResultPath,
      tokenDigest: writer.token_digest,
    })
    if (
      reader.digest_matches !== true ||
      reader.reveal_events !== 1 ||
      reader.cross_tenant_matches !== 0 ||
      reader.plaintext_persisted !== false
    ) {
      throw new Error('reader process did not return complete bootstrap encryption evidence')
    }

    process.stdout.write(
      `${JSON.stringify({
        status: 'passed',
        database_identity: TEST_IDENTITY,
        writer_process: 'passed',
        wrong_key_reader: 'failed_closed_without_mutation',
        separate_reader_process: 'passed',
        ciphertext_version: 'proof-v2',
        tenant_scope: 'passed',
        reveal_audit: 'passed',
        plaintext_persistence: 'not_observed',
      })}\n`
    )
  } finally {
    await pool.end()
    rmSync(temporaryRoot, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'bootstrap encryption proof failed')
  process.exitCode = 1
})
