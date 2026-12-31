import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import {
  validateGithubFixtureProvenance,
  validateUpgradeFixtureAttestation,
} from './verify-upgrade-fixture-attestation.mjs'

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])])
    )
  }
  return value
}

function signedAttestation(fixtureSha256 = 'a'.repeat(64)) {
  const unsigned = {
    schema: 'sara.schema-v1-sanitized-upgrade-fixture.v2',
    fixture_sha256: fixtureSha256,
    attestor: 'governed-sanitization-pipeline',
    attested_at: '2026-09-12T18:00:00.000Z',
    provenance: {
      pipeline_repository: 'stefankra/SARA-private-fixtures',
      pipeline_run_id: '1234567',
      pipeline_workflow_ref:
        'stefankra/SARA-private-fixtures/.github/workflows/schema-v1-sanitize-upgrade-fixture.yml@refs/heads/dev',
      sanitizer_commit_sha: 'c'.repeat(40),
      source_release_commit_sha: 'b'.repeat(40),
      source_release_manifest_sha256: 'd'.repeat(64),
    },
    checks: [
      { check: 'credential-columns-null', passed: true },
      { check: 'external-identifiers-replaced', passed: true },
      { check: 'free-text-scrubbed', passed: true },
      { check: 'row-counts-preserved', passed: true },
    ],
  }
  return {
    ...unsigned,
    sha256: createHash('sha256')
      .update(JSON.stringify(canonical(unsigned)))
      .digest('hex'),
  }
}

test('accepts an exact self-digested sanitization attestation bound to the fixture', () => {
  const document = signedAttestation()
  assert.equal(
    validateUpgradeFixtureAttestation(document, {
      expectedFixtureSha256: 'a'.repeat(64),
      expectedSourceReleaseCommitSha: 'b'.repeat(40),
      expectedSourceRepository: 'stefankra/SARA-private-fixtures',
    }),
    document
  )
})

test('rejects fixture substitution, failed/missing checks, and attestation edits', () => {
  const document = signedAttestation()
  const expected = {
    expectedFixtureSha256: 'a'.repeat(64),
    expectedSourceReleaseCommitSha: 'b'.repeat(40),
    expectedSourceRepository: 'stefankra/SARA-private-fixtures',
  }
  assert.throws(() =>
    validateUpgradeFixtureAttestation(document, {
      ...expected,
      expectedFixtureSha256: 'c'.repeat(64),
    })
  )
  assert.throws(() =>
    validateUpgradeFixtureAttestation(document, {
      ...expected,
      expectedSourceReleaseCommitSha: 'e'.repeat(40),
    })
  )
  assert.throws(() =>
    validateUpgradeFixtureAttestation(
      {
        ...document,
        checks: document.checks.map((entry, index) =>
          index ? entry : { ...entry, passed: false }
        ),
      },
      expected
    )
  )
  assert.throws(() =>
    validateUpgradeFixtureAttestation({ ...document, attestor: 'manual' }, expected)
  )
})

test('requires GitHub release digests and the successful governed sanitization run', () => {
  const attestation = signedAttestation()
  const repository = attestation.provenance.pipeline_repository
  const fixtureSha256 = attestation.fixture_sha256
  const attestationSha256 = 'e'.repeat(64)
  const release = {
    assets: [
      {
        digest: `sha256:${fixtureSha256}`,
        name: 'schema-v1-upgrade-source.dump',
        uploader: { login: 'github-actions[bot]' },
      },
      {
        digest: `sha256:${attestationSha256}`,
        name: 'schema-v1-upgrade-source.sanitization.json',
        uploader: { login: 'github-actions[bot]' },
      },
    ],
    draft: false,
    id: 99,
    prerelease: false,
    tag_name: 'schema-v1-fixture-bbbbbbb',
    target_commitish: attestation.provenance.sanitizer_commit_sha,
  }
  const workflowRun = {
    conclusion: 'success',
    event: 'workflow_dispatch',
    head_branch: 'dev',
    head_sha: attestation.provenance.sanitizer_commit_sha,
    id: Number(attestation.provenance.pipeline_run_id),
    path: '.github/workflows/schema-v1-sanitize-upgrade-fixture.yml',
    repository: { full_name: repository },
  }
  assert.deepEqual(
    validateGithubFixtureProvenance({
      attestation,
      attestationSha256,
      fixtureSha256,
      release,
      releaseRef: release.tag_name,
      repository,
      workflowRun,
    }),
    { releaseId: 99, workflowRunId: workflowRun.id }
  )
  assert.throws(() =>
    validateGithubFixtureProvenance({
      attestation,
      attestationSha256,
      fixtureSha256,
      release: {
        ...release,
        assets: release.assets.map((asset, index) =>
          index === 0 ? { ...asset, digest: `sha256:${'f'.repeat(64)}` } : asset
        ),
      },
      releaseRef: release.tag_name,
      repository,
      workflowRun,
    })
  )
  assert.throws(() =>
    validateGithubFixtureProvenance({
      attestation,
      attestationSha256,
      fixtureSha256,
      release,
      releaseRef: release.tag_name,
      repository,
      workflowRun: { ...workflowRun, conclusion: 'failure' },
    })
  )
})
