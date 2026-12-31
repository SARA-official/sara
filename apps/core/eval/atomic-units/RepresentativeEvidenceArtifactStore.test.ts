import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { writeImmutableRepresentativeArtifact } from './RepresentativeEvidenceArtifactStore'

describe('writeImmutableRepresentativeArtifact', () => {
  it('persists one immutable artifact, verifies retry content, and rejects replacement', async () => {
    // Given
    const directory = await mkdtemp(join(tmpdir(), 'sara-representative-artifact-'))
    const path = join(directory, 'manifest.json')
    try {
      // When
      const first = await writeImmutableRepresentativeArtifact({ path, value: { redacted: true } })
      const retry = await writeImmutableRepresentativeArtifact({ path, value: { redacted: true } })

      // Then
      expect(first).toEqual(retry)
      expect(await readFile(first.sha256_path, 'utf8')).toContain(first.file_hash)
      await expect(
        writeImmutableRepresentativeArtifact({ path, value: { redacted: false } })
      ).rejects.toThrow(/immutable artifact already exists/i)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
