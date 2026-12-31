#!/usr/bin/env node

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const SCHEMA = 'sara.schema-v1-sanitized-upgrade-fixture.v2'
const REQUIRED_CHECKS = Object.freeze([
  'credential-columns-null',
  'external-identifiers-replaced',
  'free-text-scrubbed',
  'row-counts-preserved',
])
const SHA256 = /^[0-9a-f]{64}$/u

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

function digest(value) {
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')
}

export function validateUpgradeFixtureAttestation(
  document,
  { expectedFixtureSha256, expectedSourceReleaseCommitSha, expectedSourceRepository }
) {
  assert.match(expectedFixtureSha256, SHA256, 'fixture SHA-256 is invalid')
  assert.match(expectedSourceReleaseCommitSha, /^[0-9a-f]{40}$/u, 'source release SHA is invalid')
  assert.match(
    expectedSourceRepository,
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u,
    'source repository is invalid'
  )
  assert.deepEqual(Object.keys(document).sort(), [
    'attested_at',
    'attestor',
    'checks',
    'fixture_sha256',
    'provenance',
    'schema',
    'sha256',
  ])
  assert.equal(document.schema, SCHEMA)
  assert.equal(document.attestor, 'governed-sanitization-pipeline')
  assert.equal(document.fixture_sha256, expectedFixtureSha256)
  assert.deepEqual(Object.keys(document.provenance).sort(), [
    'pipeline_repository',
    'pipeline_run_id',
    'pipeline_workflow_ref',
    'sanitizer_commit_sha',
    'source_release_commit_sha',
    'source_release_manifest_sha256',
  ])
  assert.equal(document.provenance.pipeline_repository, expectedSourceRepository)
  assert.equal(document.provenance.source_release_commit_sha, expectedSourceReleaseCommitSha)
  assert.match(document.provenance.sanitizer_commit_sha, /^[0-9a-f]{40}$/u)
  assert.match(document.provenance.source_release_manifest_sha256, SHA256)
  assert.match(document.provenance.pipeline_run_id, /^[1-9][0-9]*$/u)
  assert.equal(
    document.provenance.pipeline_workflow_ref,
    `${expectedSourceRepository}/.github/workflows/schema-v1-sanitize-upgrade-fixture.yml@refs/heads/dev`
  )
  assert.equal(new Date(document.attested_at).toISOString(), document.attested_at)
  assert.deepEqual(
    document.checks,
    REQUIRED_CHECKS.map((check) => ({ check, passed: true }))
  )
  assert.match(document.sha256, SHA256)
  const { sha256, ...unsigned } = document
  assert.equal(sha256, digest(unsigned), 'sanitization attestation self-digest differs')
  return document
}

export function validateGithubFixtureProvenance({
  attestation,
  attestationSha256,
  fixtureSha256,
  release,
  releaseRef,
  repository,
  workflowRun,
}) {
  assert.equal(release.tag_name, releaseRef, 'fixture release tag differs')
  assert.equal(release.draft, false, 'fixture release must not be a draft')
  assert.equal(release.prerelease, false, 'fixture release must not be a prerelease')
  assert.equal(
    release.target_commitish,
    attestation.provenance.sanitizer_commit_sha,
    'fixture release is not bound to the sanitizer commit'
  )
  assert.equal(workflowRun.id, Number(attestation.provenance.pipeline_run_id))
  assert.equal(workflowRun.repository?.full_name, repository)
  assert.equal(workflowRun.head_sha, attestation.provenance.sanitizer_commit_sha)
  assert.equal(workflowRun.head_branch, 'dev')
  assert.equal(workflowRun.event, 'workflow_dispatch')
  assert.equal(workflowRun.conclusion, 'success')
  assert.equal(
    workflowRun.path,
    '.github/workflows/schema-v1-sanitize-upgrade-fixture.yml',
    'fixture was not produced by the governed sanitization workflow'
  )
  const expectedAssets = new Map([
    ['schema-v1-upgrade-source.dump', fixtureSha256],
    ['schema-v1-upgrade-source.sanitization.json', attestationSha256],
  ])
  const observedAssets = new Map((release.assets ?? []).map((asset) => [asset.name, asset]))
  for (const [name, expectedSha256] of expectedAssets) {
    const asset = observedAssets.get(name)
    assert.equal(asset?.digest, `sha256:${expectedSha256}`, `${name} release digest differs`)
    assert.equal(
      asset?.uploader?.login,
      'github-actions[bot]',
      `${name} uploader is not GitHub Actions`
    )
  }
  return Object.freeze({ releaseId: release.id, workflowRunId: workflowRun.id })
}

function main() {
  const [
    path,
    expectedFixtureSha256,
    expectedSourceRepository,
    expectedSourceReleaseCommitSha,
    expectedAttestationSha256,
    releaseRef,
    releaseMetadataPath,
    workflowRunMetadataPath,
  ] = process.argv.slice(2)
  if (
    !path ||
    !expectedFixtureSha256 ||
    !expectedSourceRepository ||
    !expectedSourceReleaseCommitSha ||
    !expectedAttestationSha256 ||
    !releaseRef ||
    !releaseMetadataPath ||
    !workflowRunMetadataPath
  ) {
    throw new Error(
      'usage: verify-upgrade-fixture-attestation.mjs <manifest> <fixture-sha256> <fixture-repository> <source-release-sha> <attestation-sha256> <release-ref> <release-metadata> <workflow-run-metadata>'
    )
  }
  assert.match(expectedAttestationSha256, SHA256, 'attestation SHA-256 is invalid')
  const attestation = validateUpgradeFixtureAttestation(JSON.parse(readFileSync(path, 'utf8')), {
    expectedFixtureSha256,
    expectedSourceReleaseCommitSha,
    expectedSourceRepository,
  })
  const provenance = validateGithubFixtureProvenance({
    attestation,
    attestationSha256: expectedAttestationSha256,
    fixtureSha256: expectedFixtureSha256,
    release: JSON.parse(readFileSync(releaseMetadataPath, 'utf8')),
    releaseRef,
    repository: expectedSourceRepository,
    workflowRun: JSON.parse(readFileSync(workflowRunMetadataPath, 'utf8')),
  })
  process.stdout.write(`${JSON.stringify({ ...provenance, schema: SCHEMA, verified: true })}\n`)
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  try {
    main()
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
