import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  loadVersionedKeyRing,
  validateApiKeyEncryptionKey,
  validateGeneralEncryptionKey,
} from './VersionedKeyRing'

const temporaryDirectories: string[] = []

function keyRingFile(value: unknown, mode = 0o600): string {
  const directory = mkdtempSync(join(tmpdir(), 'sara-key-ring-'))
  temporaryDirectories.push(directory)
  const path = join(directory, 'keyring.json')
  writeFileSync(path, JSON.stringify(value), { mode })
  chmodSync(path, mode)
  return path
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('VersionedKeyRing', () => {
  it('loads one active key and one exact designated legacy key from a private file', () => {
    const path = keyRingFile({
      active: 'api-v2',
      legacy: 'api-v1',
      keys: { 'api-v1': '11'.repeat(32), 'api-v2': '22'.repeat(32) },
    })
    const ring = loadVersionedKeyRing(
      {
        domain: 'api-key',
        fileEnvName: 'API_KEY_ENCRYPTION_KEYRING_FILE',
        legacyEnvName: 'API_KEY_ENCRYPTION_KEY',
        validateKey: validateApiKeyEncryptionKey,
      },
      { API_KEY_ENCRYPTION_KEYRING_FILE: path }
    )

    expect(ring.activeVersion).toBe('api-v2')
    expect(ring.legacyVersion).toBe('api-v1')
    expect(ring.activeKey()).toBe('22'.repeat(32))
    expect(ring.legacyKey()).toBe('11'.repeat(32))
    expect(() => ring.keyForVersion('api-v3')).toThrow('version is not configured')
  })

  it('rejects a group-readable key ring file', () => {
    const path = keyRingFile(
      {
        active: 'general-v2',
        legacy: 'general-v1',
        keys: { 'general-v1': 'legacy-key-material', 'general-v2': 'active-key-material' },
      },
      0o640
    )
    expect(() =>
      loadVersionedKeyRing(
        {
          domain: 'general',
          fileEnvName: 'GENERAL_ENCRYPTION_KEYRING_FILE',
          legacyEnvName: 'ENCRYPTION_KEY',
          validateKey: validateGeneralEncryptionKey,
        },
        { GENERAL_ENCRYPTION_KEYRING_FILE: path }
      )
    ).toThrow('must not be group- or world-readable')
  })

  // A process that reads a key ring it does not own is reading material another identity can
  // rewrite. Both poles are asserted because the CI path that broke on 2026-09-16 -- a root test
  // process reading a runner-owned file -- is repairable in two directions and only one of them is
  // honest: hand the reader back to the owning identity, never widen this check.
  it('accepts a key ring owned by the reading identity and refuses one owned by another', () => {
    const options = {
      domain: 'general' as const,
      fileEnvName: 'GENERAL_ENCRYPTION_KEYRING_FILE' as const,
      legacyEnvName: 'ENCRYPTION_KEY' as const,
      validateKey: validateGeneralEncryptionKey,
    }
    const path = keyRingFile({
      active: 'general-v1',
      keys: { 'general-v1': 'owned-by-the-reading-identity' },
    })
    const owner = statSync(path).uid

    const getuid = vi.spyOn(process, 'getuid').mockReturnValue(owner)
    expect(
      loadVersionedKeyRing(options, { GENERAL_ENCRYPTION_KEYRING_FILE: path }).activeKey()
    ).toBe('owned-by-the-reading-identity')

    getuid.mockReturnValue(owner + 1)
    expect(() => loadVersionedKeyRing(options, { GENERAL_ENCRYPTION_KEYRING_FILE: path })).toThrow(
      'key ring file must be owned by the runtime user'
    )
    getuid.mockRestore()
  })

  it('requires an explicit flag for the single-key environment migration bridge', () => {
    const options = {
      domain: 'general' as const,
      fileEnvName: 'GENERAL_ENCRYPTION_KEYRING_FILE' as const,
      legacyEnvName: 'ENCRYPTION_KEY' as const,
      validateKey: validateGeneralEncryptionKey,
    }
    expect(() => loadVersionedKeyRing(options, { ENCRYPTION_KEY: 'legacy-key-material' })).toThrow(
      'explicit legacy migration bridge'
    )

    const ring = loadVersionedKeyRing(options, {
      ENCRYPTION_KEY: 'legacy-key-material',
      SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE: 'true',
    })
    expect(ring.source).toBe('legacy-env-bridge')
    expect(ring.activeVersion).toBe(ring.legacyVersion)
  })

  it('allows an active-only file after legacy observation and retirement', () => {
    const path = keyRingFile({
      active: 'general-v3',
      keys: { 'general-v3': 'retired-legacy-active-key' },
    })
    const ring = loadVersionedKeyRing(
      {
        domain: 'general',
        fileEnvName: 'GENERAL_ENCRYPTION_KEYRING_FILE',
        legacyEnvName: 'ENCRYPTION_KEY',
        validateKey: validateGeneralEncryptionKey,
      },
      { GENERAL_ENCRYPTION_KEYRING_FILE: path }
    )
    expect(ring.legacyVersion).toBeNull()
    expect(() => ring.legacyKey()).toThrow('legacy encryption key is not configured')
  })
})
