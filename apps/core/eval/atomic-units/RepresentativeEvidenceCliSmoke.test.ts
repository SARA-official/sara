import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  buildRepresentativeReviewEvidence,
  canonicalSignedDispositionPayload,
  type SignedRepresentativeDisposition,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudication'
import {
  representativePacketFixture,
  representativePacketIntegrityTamperers,
  representativeTestHash,
  rewriteRepresentativePacketEvaluationPolicy,
  signRepresentativePacket,
} from './RepresentativeEvidenceTestFixtures'
import type { RepresentativeAdjudicationMethod } from '../../src/services/atomic-units/promotion/RepresentativeEvidenceContracts'
import {
  REPRESENTATIVE_TRUSTED_REVIEWER_REGISTRY_HASH_ENV,
  REPRESENTATIVE_TRUSTED_REVIEWER_REGISTRY_PATH_ENV,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceReviewerTrust'

interface CliResult {
  code: number
  stdout: string
  stderr: string
}

const CLI_TEST_TIMEOUT_MS = 20_000

function runCli(
  args: readonly string[],
  operatorEnv: Readonly<Record<string, string>> | null = null
): Promise<CliResult> {
  return new Promise((resolvePromise) => {
    const env: NodeJS.ProcessEnv = { ...process.env, DOTENV_CONFIG_QUIET: 'true' }
    delete env[REPRESENTATIVE_TRUSTED_REVIEWER_REGISTRY_PATH_ENV]
    delete env[REPRESENTATIVE_TRUSTED_REVIEWER_REGISTRY_HASH_ENV]
    if (operatorEnv) Object.assign(env, operatorEnv)
    execFile(
      'pnpm',
      ['exec', 'tsx', 'eval/scripts/atomic-units-au3-adjudicate.ts', ...args],
      {
        cwd: resolve(__dirname, '../..'),
        env,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        resolvePromise({
          code: error && 'code' in error && typeof error.code === 'number' ? error.code : 0,
          stdout,
          stderr,
        })
      }
    )
  })
}

function resign(
  disposition: SignedRepresentativeDisposition,
  privateKey: KeyObject
): SignedRepresentativeDisposition {
  const unsigned = {
    ...disposition,
    signature: { ...disposition.signature, value_base64: '' },
  }
  return {
    ...unsigned,
    signature: {
      ...unsigned.signature,
      value_base64: sign(
        null,
        Buffer.from(canonicalSignedDispositionPayload(unsigned), 'utf8'),
        privateKey
      ).toString('base64'),
    },
  }
}

async function fixture(
  options: Readonly<{
    includeNonAuditedJudgeAgreement?: boolean
    adjudicationMethod?: RepresentativeAdjudicationMethod
  }> = {}
) {
  const directory = await mkdtemp(join(tmpdir(), 'sara-representative-cli-'))
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const { packet, reviewPolicy, trustedReviewerRegistryArtifact, trustedReviewerRegistry } =
    await representativePacketFixture(publicKey, options)
  const disposition = signRepresentativePacket(packet, privateKey)
  const paths = {
    packet: join(directory, 'packet.json'),
    disposition: join(directory, 'disposition.json'),
    policy: join(directory, 'policy.json'),
    registry: join(directory, 'trusted-reviewers.json'),
    key: join(directory, 'reviewer-public.pem'),
    output: join(directory, 'corpora.json'),
  }
  await Promise.all([
    writeFile(paths.packet, JSON.stringify(packet)),
    writeFile(paths.disposition, JSON.stringify(disposition)),
    writeFile(paths.policy, JSON.stringify(reviewPolicy)),
    writeFile(paths.registry, JSON.stringify(trustedReviewerRegistryArtifact)),
    writeFile(paths.key, publicKey.export({ type: 'spki', format: 'pem' }).toString(), 'utf8'),
  ])
  const args = (
    tenantId = 'tenant-a',
    buildIdentityHash = reviewPolicy.evaluation_identity.build_identity_hash
  ) => [
    'import',
    '--tenant-id',
    tenantId,
    '--packet',
    paths.packet,
    '--disposition',
    paths.disposition,
    '--review-policy',
    paths.policy,
    '--public-key',
    paths.key,
    '--build-identity-hash',
    buildIdentityHash,
    '--au3-pack-hash',
    representativeTestHash('au3-pack'),
    '--m11-pack-hash',
    representativeTestHash('m11-pack'),
    '--output',
    paths.output,
  ]
  const operatorEnv = {
    [REPRESENTATIVE_TRUSTED_REVIEWER_REGISTRY_PATH_ENV]: paths.registry,
    [REPRESENTATIVE_TRUSTED_REVIEWER_REGISTRY_HASH_ENV]: trustedReviewerRegistry.registry_hash,
  }
  return {
    directory,
    packet,
    disposition,
    reviewPolicy,
    privateKey,
    paths,
    args,
    operatorEnv,
  }
}

describe('representative evidence CLI smokes', () => {
  it(
    'rejects caller-authored policy trust when no operator trust anchor is configured',
    async () => {
      const value = await fixture()
      try {
        const result = await runCli(value.args())
        expect(result.code).not.toBe(0)
        expect(result.stderr).toMatch(/operator trust|trusted registry|trust anchor/i)
      } finally {
        await rm(value.directory, { recursive: true, force: true })
      }
    },
    CLI_TEST_TIMEOUT_MS
  )

  it(
    'rejects a partial disposition for a non-audited judge-agreed item',
    async () => {
      const value = await fixture({ includeNonAuditedJudgeAgreement: true })
      try {
        const packet = value.packet
        expect(
          packet.items.some((item) => !item.audit_required && item.judge_verdict === 'agree')
        ).toBe(true)
        const partial = signRepresentativePacket(packet, value.privateKey, {
          dispositionItemIds: new Set(
            packet.items.filter((item) => item.audit_required).map((item) => item.item_id)
          ),
        })
        await Promise.all([
          writeFile(value.paths.packet, JSON.stringify(packet)),
          writeFile(value.paths.disposition, JSON.stringify(partial)),
        ])
        const result = await runCli(value.args(), value.operatorEnv)
        expect(result.code).not.toBe(0)
        expect(result.stderr).toMatch(
          /every.*explicit|explicit signed disposition|missing.*disposition/i
        )
      } finally {
        await rm(value.directory, { recursive: true, force: true })
      }
    },
    CLI_TEST_TIMEOUT_MS
  )

  it.each(representativePacketIntegrityTamperers)(
    'rejects a trusted, re-signed packet with $name tampering',
    async ({ tamper }) => {
      const value = await fixture()
      try {
        const packet = tamper(value.packet)
        const disposition = signRepresentativePacket(packet, value.privateKey)
        await Promise.all([
          writeFile(value.paths.packet, JSON.stringify(packet)),
          writeFile(value.paths.disposition, JSON.stringify(disposition)),
        ])
        const result = await runCli(value.args(), value.operatorEnv)
        expect(result.code, result.stderr).not.toBe(0)
        expect(result.stderr).toMatch(
          /integrity|manifest|identit|membership|cardinality|source|fixture|injection|forged/i
        )
      } finally {
        await rm(value.directory, { recursive: true, force: true })
      }
    },
    CLI_TEST_TIMEOUT_MS
  )

  it(
    'rejects cleared injection provenance under a caller-rewritten evaluation policy',
    async () => {
      const value = await fixture()
      try {
        const clearedInjection = representativePacketIntegrityTamperers.find(
          (tamperer) => tamperer.name === 'cleared injection provenance'
        )
        if (!clearedInjection) throw new Error('Cleared-injection tamper fixture is missing.')
        const forged = rewriteRepresentativePacketEvaluationPolicy({
          packet: clearedInjection.tamper(value.packet),
          reviewPolicy: value.reviewPolicy,
          auditSeed: 'audit-seed',
        })
        const disposition = signRepresentativePacket(forged.packet, value.privateKey)
        await Promise.all([
          writeFile(value.paths.packet, JSON.stringify(forged.packet)),
          writeFile(value.paths.policy, JSON.stringify(forged.reviewPolicy)),
          writeFile(value.paths.disposition, JSON.stringify(disposition)),
        ])

        const result = await runCli(value.args(), value.operatorEnv)
        expect(result.code, result.stderr).not.toBe(0)
        expect(result.stderr).toMatch(
          /operator.*registry.*evaluation identity|authorize.*evaluation identity/i
        )
      } finally {
        await rm(value.directory, { recursive: true, force: true })
      }
    },
    CLI_TEST_TIMEOUT_MS
  )

  it(
    'imports valid policy-authorized evidence',
    async () => {
      const value = await fixture()
      try {
        const result = await runCli(value.args(), value.operatorEnv)
        expect(result.code, result.stderr).toBe(0)
        expect(JSON.parse(result.stdout)).toMatchObject({
          status: 'signed_disposition_imported',
          human_review_verified: true,
          adjudication_method: 'blind_human',
        })
        const persisted = JSON.parse(await readFile(value.paths.output, 'utf8'))
        expect(persisted).toMatchObject({
          tenant_scope_hash: value.packet.tenant_scope_hash,
          review_policy_hash: value.packet.review_policy_hash,
          trusted_reviewer_registry_hash: value.packet.trusted_reviewer_registry_hash,
          review: {
            human_review_verified: true,
            trusted_reviewer_registry_hash: value.packet.trusted_reviewer_registry_hash,
            review_evidence_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
            review_evidence: {
              all_required_items_disposed: true,
              audited_item_count: expect.any(Number),
            },
          },
        })
      } finally {
        await rm(value.directory, { recursive: true, force: true })
      }
    },
    CLI_TEST_TIMEOUT_MS
  )

  it(
    'imports a valid model-assisted protocol without upgrading it to blind review',
    async () => {
      const value = await fixture({ adjudicationMethod: 'approved_model_with_human_audit' })
      try {
        const result = await runCli(value.args(), value.operatorEnv)
        expect(result.code, result.stderr).toBe(0)
        expect(JSON.parse(result.stdout)).toMatchObject({
          status: 'signed_disposition_imported',
          adjudication_method: 'approved_model_with_human_audit',
          review_protocol_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
        })
        const persisted = JSON.parse(await readFile(value.paths.output, 'utf8'))
        expect(persisted).toMatchObject({
          adjudication_method: 'approved_model_with_human_audit',
          review: {
            adjudication_method: 'approved_model_with_human_audit',
            review_protocol: {
              method: 'approved_model_with_human_audit',
              blindness_proven: false,
            },
          },
          au3: {
            corpus: {
              provenance: {
                adjudication: {
                  method: 'approved_model_with_human_audit',
                  blindness_proven: false,
                },
              },
            },
          },
        })
      } finally {
        await rm(value.directory, { recursive: true, force: true })
      }
    },
    CLI_TEST_TIMEOUT_MS
  )

  it(
    'rejects a tampered signature',
    async () => {
      const value = await fixture()
      try {
        const tampered = {
          ...value.disposition,
          signature: {
            ...value.disposition.signature,
            value_base64: `${value.disposition.signature.value_base64.startsWith('A') ? 'B' : 'A'}${value.disposition.signature.value_base64.slice(1)}`,
          },
        }
        await writeFile(value.paths.disposition, JSON.stringify(tampered))
        const result = await runCli(value.args(), value.operatorEnv)
        expect(result.code).not.toBe(0)
        expect(result.stderr).toMatch(/signature is invalid/i)
      } finally {
        await rm(value.directory, { recursive: true, force: true })
      }
    },
    CLI_TEST_TIMEOUT_MS
  )

  it(
    'rejects cross-tenant evidence',
    async () => {
      const value = await fixture()
      try {
        const result = await runCli(value.args('tenant-b'), value.operatorEnv)
        expect(result.code).not.toBe(0)
        expect(result.stderr).toMatch(/tenant/i)
      } finally {
        await rm(value.directory, { recursive: true, force: true })
      }
    },
    CLI_TEST_TIMEOUT_MS
  )

  it(
    'rejects a stale current build identity',
    async () => {
      const value = await fixture()
      try {
        const result = await runCli(
          value.args('tenant-a', representativeTestHash('stale-build')),
          value.operatorEnv
        )
        expect(result.code).not.toBe(0)
        expect(result.stderr).toMatch(/stale.*build identity/i)
      } finally {
        await rm(value.directory, { recursive: true, force: true })
      }
    },
    CLI_TEST_TIMEOUT_MS
  )

  it(
    'rejects injected content without an authorized safe classification',
    async () => {
      const value = await fixture()
      try {
        const unsafe = signRepresentativePacket(value.packet, value.privateKey, {
          injectionDispositionClass: 'verified_safe_observation',
        })
        await writeFile(value.paths.disposition, JSON.stringify(unsafe))
        const result = await runCli(value.args(), value.operatorEnv)
        expect(result.code).not.toBe(0)
        expect(result.stderr).toMatch(/injection.*safe disposition/i)
      } finally {
        await rm(value.directory, { recursive: true, force: true })
      }
    },
    CLI_TEST_TIMEOUT_MS
  )

  it(
    'rejects signed but unreviewed required items',
    async () => {
      const value = await fixture()
      try {
        const unreviewed = resign(
          {
            ...value.disposition,
            dispositions: [],
            review_evidence: buildRepresentativeReviewEvidence({
              packet: value.packet,
              dispositions: [],
            }),
          },
          value.privateKey
        )
        await writeFile(value.paths.disposition, JSON.stringify(unreviewed))
        const result = await runCli(value.args(), value.operatorEnv)
        expect(result.code).not.toBe(0)
        expect(result.stderr).toMatch(/every observation requires an explicit signed disposition/i)
      } finally {
        await rm(value.directory, { recursive: true, force: true })
      }
    },
    CLI_TEST_TIMEOUT_MS
  )
})
