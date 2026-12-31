import de from '../../../messages/de/dam.json'
import en from '../../../messages/en/dam.json'
import { assetLifecycleKey } from './damAssetStatus'

describe('DAM asset lifecycle labels', () => {
  it('maps every persisted asset state to a localized label and exposes unknown states', () => {
    const states = [
      'uploading',
      'uploaded',
      'ingesting',
      'processing',
      'ready',
      'failed',
      'deleted',
    ] as const

    for (const state of states) {
      const key = assetLifecycleKey(state).split('.')[1] as keyof typeof de.lifecycle
      expect(key).toBe(state)
      expect(de.lifecycle[key]).toBeTruthy()
      expect(en.lifecycle[key]).toBeTruthy()
    }

    expect(de.lifecycle.ingesting).toContain('ausstehend')
    expect(assetLifecycleKey('future_state')).toBe('lifecycle.unknown')
    expect(assetLifecycleKey('constructor')).toBe('lifecycle.unknown')
    expect(de.lifecycle.unknown).toContain('{status}')
    expect(en.lifecycle.unknown).toContain('{status}')
  })
})
