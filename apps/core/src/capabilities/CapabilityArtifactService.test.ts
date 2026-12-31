import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { describe, expect, it } from 'vitest'

import { capabilityArtifactService } from './CapabilityArtifactService'
import { capabilityBuildPlannerService } from './CapabilityBuildPlannerService'
import { capabilitySandboxService } from './CapabilitySandboxService'
import type { CapabilityBuildContext } from './types'
import {
  artifactLocalPath,
  artifactRef,
  canonicalArtifactRefMatches,
  pathFromArtifactRef,
} from './utils'

function recordFrom(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function arrayFrom(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function sandboxRuntimeUnavailable(error: string | null): boolean {
  return (
    /spawn bwrap ENOENT/i.test(error || '') ||
    /bwrap:.*(?:operation not permitted|permission denied|no permissions)/i.test(error || '')
  )
}

function newsletterContext(): CapabilityBuildContext {
  const rawRequest =
    'Build a read-only tool which finds all newsletters in emails and is able to unsubscribe from them.'
  const plan = capabilityBuildPlannerService.buildPlanFromDemand({
    demand: {
      id: 'demand-newsletter-dedupe',
      raw_request: rawRequest,
      normalized_intent: 'find newsletters and unsubscribe',
      detected_objects: ['email_message'],
      missing_capabilities: ['newsletter_discovery'],
      risk_assessment: {
        side_effect_level: 'external_write',
      },
    },
  })
  const discoverStep = plan.steps[0]
  if (!discoverStep) throw new Error('missing discovery step')

  return {
    capability: {
      name: 'Find Newsletters',
      slug: discoverStep.spec.slug,
    },
    spec: discoverStep.spec,
  } as unknown as CapabilityBuildContext
}

function genericContext(): CapabilityBuildContext {
  const rawRequest = 'Find contract deadlines across uploaded documents.'
  const plan = capabilityBuildPlannerService.buildPlanFromDemand({
    demand: {
      id: 'demand-contract-deadlines',
      raw_request: rawRequest,
      normalized_intent: 'find contract deadlines',
      detected_objects: ['document'],
      missing_capabilities: ['document_deadline_scanner'],
      risk_assessment: {
        side_effect_level: 'read_only',
      },
    },
  })
  const step = plan.steps[0]
  if (!step) throw new Error('missing generic step')

  return {
    capability: {
      name: 'Find Contract Deadlines',
      slug: step.spec.slug,
    },
    spec: step.spec,
  } as unknown as CapabilityBuildContext
}

describe('CapabilityArtifactService newsletter discovery artifacts', () => {
  it('deduplicates newsletter unsubscribe candidates by sender', async ({ skip }) => {
    const artifact = capabilityArtifactService.generateArtifact(newsletterContext())
    const result = await capabilitySandboxService.runPython({
      content: artifact.content,
      inputJson: {
        raw_request:
          'Build a read-only tool which finds all newsletters in emails and is able to unsubscribe from them.',
        items: [
          {
            id: 'acme-1',
            sender: 'Acme Weekly <newsletter@acme.example>',
            subject: 'Acme Weekly: May product updates',
            body_preview: 'Weekly newsletter with product updates and unsubscribe preferences.',
            headers: {
              'List-Unsubscribe':
                '<mailto:unsubscribe@acme.example>, <https://acme.example/unsubscribe?id=weekly>',
              'List-ID': 'Acme Weekly <weekly.acme.example>',
            },
          },
          {
            id: 'acme-2',
            from: 'Acme Weekly <newsletter@acme.example>',
            subject: 'Acme Weekly: second update',
            snippet: 'Another weekly newsletter issue with an unsubscribe link.',
            headers: {
              'list-unsubscribe':
                '<mailto:unsubscribe@acme.example>, <https://acme.example/unsubscribe?id=weekly>',
              'list-id': 'Acme Weekly <weekly.acme.example>',
            },
          },
          {
            id: 'design-1',
            sender: 'Design Digest <updates@design.example>',
            subject: 'Design Digest: tools and articles',
            body_preview: 'A weekly digest. Click unsubscribe to stop receiving this digest.',
            headers: {
              'List-Unsubscribe': '<https://design.example/preferences/unsubscribe>',
              'List-ID': 'Design Digest <digest.design.example>',
            },
          },
          {
            id: 'security-1',
            sender: 'Security <security@example.test>',
            subject: 'Your password reset code',
            body_preview: 'Use this one-time code to reset your password.',
            headers: {},
          },
        ],
      },
    })

    if (sandboxRuntimeUnavailable(result.error)) skip()

    expect(result.success).toBe(true)
    const data = recordFrom(recordFrom(result.output_json).data)
    const candidates = arrayFrom(data.newsletter_candidates).map(recordFrom)

    expect(data.candidate_count).toBe(2)
    expect(candidates.map((candidate) => candidate.sender_key).sort()).toEqual([
      'newsletter@acme.example',
      'updates@design.example',
    ])

    const acme = candidates.find((candidate) => candidate.sender_key === 'newsletter@acme.example')
    expect(acme?.message_count).toBe(2)
    expect(
      arrayFrom(acme?.source_refs)
        .map((ref) => recordFrom(ref).id)
        .sort()
    ).toEqual(['acme-1', 'acme-2'])
    expect(recordFrom(acme?.source_ref)).toEqual({
      type: 'newsletter_sender',
      id: 'newsletter-sender-newsletter@acme.example',
    })
  })
})

describe('CapabilityArtifactService generic scanner artifacts', () => {
  it('returns expected positives and rejects representative negatives', async ({ skip }) => {
    const artifact = capabilityArtifactService.generateArtifact(genericContext())
    const result = await capabilitySandboxService.runPython({
      content: artifact.content,
      inputJson: {
        raw_request: 'Find contract deadlines across uploaded documents.',
        items: [
          {
            id: 'representative-positive-1',
            title: 'Master services agreement',
            body: 'The contract renewal deadline is 2026-06-30.',
          },
          {
            id: 'representative-negative-1',
            title: 'Office lunch note',
            body: 'Menu preferences for the Friday lunch.',
          },
        ],
      },
    })

    if (sandboxRuntimeUnavailable(result.error)) skip()

    expect(result.success).toBe(true)
    const data = recordFrom(recordFrom(result.output_json).data)
    expect(data.candidate_count).toBe(1)
    expect(data.candidate_ids).toEqual(['representative-positive-1'])
    expect(arrayFrom(data.signal_terms)).toEqual(expect.arrayContaining(['contract', 'deadlines']))
    expect(arrayFrom(data.signal_terms)).not.toEqual(expect.arrayContaining(['documents', 'find']))

    const candidate = recordFrom(arrayFrom(data.candidates)[0])
    expect(candidate).toMatchObject({
      id: 'representative-positive-1',
      source_ref: { type: 'input_item', id: 'representative-positive-1' },
    })
    expect(arrayFrom(candidate.evidence)).toHaveLength(1)
  })
})

describe('CapabilityArtifactService canonical artifact refs', () => {
  it('roundtrips an inert attempt-0 artifact and rejects path aliases and traversal', async () => {
    const priorArtifactDir = process.env.CAPABILITY_ARTIFACT_DIR
    const artifactDir = await mkdtemp(join(tmpdir(), 'capability-artifact-ref-'))
    const refParts = {
      tenantId: '10000000-0000-4000-8000-000000000001',
      capabilityId: '20000000-0000-4000-8000-000000000002',
      version: 3,
      attemptNumber: 0,
      entrypoint: 'chat-procedure-skill-selection.json',
    }
    const content = '{"schema":"sara.chat-procedure-skill-selection.v1","skills":[]}'

    try {
      process.env.CAPABILITY_ARTIFACT_DIR = artifactDir
      const ref = artifactRef(refParts)
      const path = artifactLocalPath(refParts)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, content, 'utf8')

      expect(pathFromArtifactRef(ref)).toBe(path)
      await expect(capabilityArtifactService.readArtifactContent(ref)).resolves.toBe(content)

      for (const invalidRef of [
        ref.replace('/v3/', '/v03/'),
        ref.replace('/attempt-0/', '/attempt-00/'),
        ref.replace(refParts.tenantId, '..'),
        ref.replace(refParts.capabilityId, '%2e%2e'),
        ref.replace(refParts.entrypoint, '../selection.json'),
        ref.replace(refParts.entrypoint, '%2e%2e%2fselection.json'),
        `${ref}/extra`,
      ]) {
        expect(pathFromArtifactRef(invalidRef)).toBeNull()
        await expect(capabilityArtifactService.readArtifactContent(invalidRef)).resolves.toBeNull()
      }

      // The inert-artifact reader supports attempt 0. Executable row binding remains stricter.
      expect(canonicalArtifactRefMatches(ref, refParts)).toBe(false)
      const executableParts = { ...refParts, attemptNumber: 1, entrypoint: 'main.py' }
      expect(canonicalArtifactRefMatches(artifactRef(executableParts), executableParts)).toBe(true)

      // PostgreSQL UUID columns accept canonical UUID text independent of RFC generation bits.
      // Legacy deterministic IDs must remain readable without relaxing path/alias checks.
      const legacyUuidParts = {
        ...refParts,
        tenantId: '00000000-0000-0000-0000-000000000001',
        capabilityId: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
      }
      expect(pathFromArtifactRef(artifactRef(legacyUuidParts))).toBe(
        artifactLocalPath(legacyUuidParts)
      )
    } finally {
      if (priorArtifactDir === undefined) delete process.env.CAPABILITY_ARTIFACT_DIR
      else process.env.CAPABILITY_ARTIFACT_DIR = priorArtifactDir
      await rm(artifactDir, { recursive: true, force: true })
    }
  })

  it('stores immutable attempt-0 bytes idempotently and refuses a same-version overwrite', async () => {
    const priorArtifactDir = process.env.CAPABILITY_ARTIFACT_DIR
    const artifactDir = await mkdtemp(join(tmpdir(), 'capability-immutable-artifact-'))
    const input = {
      tenantId: '10000000-0000-4000-8000-000000000001',
      capabilityId: '20000000-0000-4000-8000-000000000002',
      version: 4,
      entrypoint: 'chat-procedure-skill-selection.json',
      content: '{"schema":"sara.chat-procedure-skill-selection.v1","skills":[]}',
    }

    try {
      process.env.CAPABILITY_ARTIFACT_DIR = artifactDir
      const first = await capabilityArtifactService.storeImmutableArtifactContent(input)
      const retry = await capabilityArtifactService.storeImmutableArtifactContent(input)

      expect(retry).toEqual(first)
      await expect(capabilityArtifactService.readArtifactContent(first.contentRef)).resolves.toBe(
        input.content
      )
      await expect(
        capabilityArtifactService.storeImmutableArtifactContent({
          ...input,
          content: `${input.content}\n`,
        })
      ).rejects.toThrow('immutable_artifact_content_conflict')
      await expect(capabilityArtifactService.readArtifactContent(first.contentRef)).resolves.toBe(
        input.content
      )
    } finally {
      if (priorArtifactDir === undefined) delete process.env.CAPABILITY_ARTIFACT_DIR
      else process.env.CAPABILITY_ARTIFACT_DIR = priorArtifactDir
      await rm(artifactDir, { recursive: true, force: true })
    }
  })

  it('refuses symlink, partial-file, and parent-escape targets without overwriting them', async () => {
    const priorArtifactDir = process.env.CAPABILITY_ARTIFACT_DIR
    const artifactDir = await mkdtemp(join(tmpdir(), 'capability-artifact-targets-'))
    const outsideDir = await mkdtemp(join(tmpdir(), 'capability-artifact-outside-'))
    const base = {
      tenantId: '10000000-0000-4000-8000-000000000001',
      capabilityId: '20000000-0000-4000-8000-000000000002',
      entrypoint: 'chat-procedure-skill-selection.json',
      content: '{"schema":"sara.chat-procedure-skill-selection.v1","skills":[]}',
    }

    try {
      process.env.CAPABILITY_ARTIFACT_DIR = artifactDir

      const symlinkInput = { ...base, version: 5, attemptNumber: 0 }
      const symlinkPath = artifactLocalPath(symlinkInput)
      const outsideFile = join(outsideDir, 'outside.json')
      await mkdir(dirname(symlinkPath), { recursive: true })
      await writeFile(outsideFile, 'outside', 'utf8')
      await symlink(outsideFile, symlinkPath)
      await expect(
        capabilityArtifactService.storeImmutableArtifactContent(symlinkInput)
      ).rejects.toThrow('immutable_artifact_target_not_regular')
      await expect(readFile(outsideFile, 'utf8')).resolves.toBe('outside')

      const partialInput = { ...base, version: 6, attemptNumber: 0 }
      const partialPath = artifactLocalPath(partialInput)
      await mkdir(dirname(partialPath), { recursive: true })
      await writeFile(partialPath, 'partial', 'utf8')
      await expect(
        capabilityArtifactService.storeImmutableArtifactContent(partialInput)
      ).rejects.toThrow('immutable_artifact_content_conflict')
      await expect(readFile(partialPath, 'utf8')).resolves.toBe('partial')

      const escapedTenantId = '30000000-0000-4000-8000-000000000003'
      await symlink(outsideDir, join(artifactDir, escapedTenantId))
      await expect(
        capabilityArtifactService.storeImmutableArtifactContent({
          ...base,
          tenantId: escapedTenantId,
          version: 7,
        })
      ).rejects.toThrow('immutable_artifact_parent_not_directory')
      await expect(readdir(outsideDir)).resolves.toEqual(['outside.json'])
    } finally {
      if (priorArtifactDir === undefined) delete process.env.CAPABILITY_ARTIFACT_DIR
      else process.env.CAPABILITY_ARTIFACT_DIR = priorArtifactDir
      await Promise.all([
        rm(artifactDir, { recursive: true, force: true }),
        rm(outsideDir, { recursive: true, force: true }),
      ])
    }
  })
})
