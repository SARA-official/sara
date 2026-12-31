import assert from 'node:assert/strict'
import { chmod, lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import test from 'node:test'

import { readImmutableEvidence, retainImmutableEvidence } from './evidence-store.mjs'

test(
  'privileged root:root mode-0600 adoption evidence is reused without overwriting after a crash',
  {
    skip:
      process.getuid?.() === 0 ? false : 'requires the privileged db-forward execution boundary',
  },
  async (context) => {
    const directory = await mkdtemp(join(tmpdir(), 'sara-db-v1-evidence-'))
    await chmod(directory, 0o700)
    context.after(() => rm(directory, { force: true, recursive: true }))

    const original = { release: 'first', value: 1 }
    assert.deepEqual(retainImmutableEvidence(directory, 'before', original), original)
    const evidencePath = join(directory, 'before.json')
    const originalBytes = await readFile(evidencePath, 'utf8')
    const metadata = await lstat(evidencePath)
    assert.deepEqual(
      { gid: metadata.gid, mode: metadata.mode & 0o777, uid: metadata.uid },
      { gid: 0, mode: 0o600, uid: 0 }
    )

    assert.deepEqual(
      retainImmutableEvidence(directory, 'before', { release: 'second', value: 2 }),
      original
    )
    assert.equal(await readFile(evidencePath, 'utf8'), originalBytes)
    assert.deepEqual(readImmutableEvidence(directory, 'before'), original)
  }
)

test('immutable adoption evidence rejects absent, malformed, and non-allowlisted files', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'sara-db-v1-evidence-'))
  await chmod(directory, 0o700)
  context.after(() => rm(directory, { force: true, recursive: true }))

  assert.throws(
    () => readImmutableEvidence(directory, 'before'),
    /ADOPTION_DATA_EVIDENCE_REQUIRED/u
  )
  assert.throws(
    () => retainImmutableEvidence(directory, '../outside', {}),
    /INVALID_ADOPTION_EVIDENCE_NAME/u
  )
})
