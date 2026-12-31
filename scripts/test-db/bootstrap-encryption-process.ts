import { createHash } from 'node:crypto'
import { chmodSync, writeFileSync } from 'node:fs'

import { Pool } from 'pg'

const ACTOR_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

function writeResult(value: Record<string, unknown>): void {
  const resultPath = requiredEnvironment('SARA_BOOTSTRAP_PROOF_RESULT_FILE')
  writeFileSync(resultPath, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 })
  chmodSync(resultPath, 0o600)
}

async function main(): Promise<void> {
  const mode = process.argv[2]
  if (!['writer', 'wrong-key-reader', 'reader'].includes(mode)) {
    throw new Error('mode must be writer, wrong-key-reader, or reader')
  }

  const databaseUrl = requiredEnvironment('DATABASE_URL')
  const tenantId = requiredEnvironment('SARA_BOOTSTRAP_PROOF_TENANT_ID')
  const operationId = requiredEnvironment('SARA_BOOTSTRAP_PROOF_OPERATION_ID')
  const expectedDigest = process.env.SARA_BOOTSTRAP_PROOF_TOKEN_DIGEST?.trim()
  const pool = new Pool({ connectionString: databaseUrl, max: 2 })
  const [{ closeDatabase }, { tenantBootstrapService }, { encryptionService }] = await Promise.all([
    import('../../apps/core/src/config/database'),
    import('../../apps/core/src/services/TenantBootstrapService'),
    import('../../apps/core/src/services/EncryptionService'),
  ])

  try {
    if (mode === 'writer') {
      const invitation = await tenantBootstrapService.replaceTenantInvitation({
        tenantId,
        actorId: ACTOR_ID,
        requestId: 'isolated-bootstrap-encryption-writer',
        idempotencyKey: 'd04fc38d-aabb-4d3f-99fa-926d85e39d0a',
        internalNote: 'Cross-process bootstrap encryption proof',
      })
      const tokenDigest = createHash('sha256').update(invitation.token).digest('hex')
      const persisted = await pool.query<{
        invitation_token_ciphertext: string
        token_hash: string
        invitation_tenant_id: string
      }>(
        `SELECT op.invitation_token_ciphertext,
                invitation.token_hash,
                invitation.tenant_id AS invitation_tenant_id
           FROM public.tenant_bootstrap_operation op
           JOIN public.tenant_invitations invitation ON invitation.id = op.invitation_id
          WHERE op.id = $1::uuid`,
        [operationId]
      )
      const row = persisted.rows[0]
      if (!row?.invitation_token_ciphertext.startsWith('sara-general:v1:proof-v2:')) {
        throw new Error('bootstrap writer did not persist the active versioned envelope')
      }
      if (row.invitation_token_ciphertext.includes(invitation.token)) {
        throw new Error('bootstrap writer persisted plaintext invitation material')
      }
      if (row.token_hash !== tokenDigest || row.invitation_tenant_id !== tenantId) {
        throw new Error('bootstrap writer persisted an invalid invitation scope or digest')
      }
      writeResult({
        mode,
        operation_id: operationId,
        tenant_id: tenantId,
        token_digest: tokenDigest,
        ciphertext_version: 'proof-v2',
        plaintext_persisted: false,
      })
      return
    }

    if (!expectedDigest) throw new Error('SARA_BOOTSTRAP_PROOF_TOKEN_DIGEST is required')

    if (mode === 'wrong-key-reader') {
      let rejectedCode: string | null = null
      try {
        await tenantBootstrapService.revealTenantInvitation({
          tenantId,
          actorId: ACTOR_ID,
          requestId: 'isolated-bootstrap-encryption-wrong-key',
          internalNote: 'Wrong-key negative proof',
        })
      } catch (error) {
        rejectedCode =
          error && typeof error === 'object' && 'code' in error ? String(error.code) : null
      }
      if (rejectedCode !== 'INVITATION_DECRYPT_FAILED') {
        throw new Error('wrong-key reader did not fail closed at the invitation boundary')
      }
      writeResult({ mode, rejected_code: rejectedCode })
      return
    }

    const invitation = await tenantBootstrapService.revealTenantInvitation({
      tenantId,
      actorId: ACTOR_ID,
      requestId: 'isolated-bootstrap-encryption-reader',
      internalNote: 'Cross-process bootstrap reveal proof',
    })
    const tokenDigest = createHash('sha256').update(invitation.token).digest('hex')
    if (tokenDigest !== expectedDigest) {
      throw new Error('separate runtime reader produced different invitation material')
    }

    const persisted = await pool.query<{
      operation_tenant_id: string
      invitation_tenant_id: string
      token_hash: string
      invitation_token_ciphertext: string
      invitation_claimed_at: Date | null
      reveal_events: string
      other_tenant_matches: string
    }>(
      `SELECT op.tenant_id AS operation_tenant_id,
              invitation.tenant_id AS invitation_tenant_id,
              invitation.token_hash,
              op.invitation_token_ciphertext,
              op.invitation_claimed_at,
              (
                SELECT COUNT(*)::text
                  FROM public.tenant_bootstrap_operation_event event
                 WHERE event.operation_id = op.id
                   AND event.event_type = 'invitation_revealed'
              ) AS reveal_events,
              (
                SELECT COUNT(*)::text
                  FROM public.tenant_invitations other_invitation
                 WHERE other_invitation.tenant_id = $3::uuid
                   AND other_invitation.token_hash = $2
              ) AS other_tenant_matches
         FROM public.tenant_bootstrap_operation op
         JOIN public.tenant_invitations invitation ON invitation.id = op.invitation_id
        WHERE op.id = $1::uuid`,
      [operationId, expectedDigest, OTHER_TENANT_ID]
    )
    const row = persisted.rows[0]
    if (
      !row ||
      row.operation_tenant_id !== tenantId ||
      row.invitation_tenant_id !== tenantId ||
      row.token_hash !== expectedDigest ||
      !row.invitation_claimed_at ||
      row.reveal_events !== '1' ||
      row.other_tenant_matches !== '0'
    ) {
      throw new Error('bootstrap reveal did not preserve scope, digest, or audit evidence')
    }
    if (
      row.invitation_token_ciphertext === invitation.token ||
      row.token_hash === invitation.token ||
      row.invitation_token_ciphertext.includes(invitation.token)
    ) {
      throw new Error('plaintext invitation material was found in persistent fields')
    }

    writeResult({
      mode,
      operation_id: operationId,
      tenant_id: tenantId,
      digest_matches: true,
      reveal_events: 1,
      cross_tenant_matches: 0,
      plaintext_persisted: false,
    })
  } finally {
    await Promise.allSettled([pool.end(), closeDatabase(), encryptionService.close()])
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'bootstrap encryption process failed')
  process.exitCode = 1
})
