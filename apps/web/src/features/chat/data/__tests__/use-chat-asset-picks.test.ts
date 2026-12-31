import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { useChatAssetPicks, type ChatAssetPick } from '../use-chat-asset-picks'

const pick = (assetId: string): ChatAssetPick => ({
  assetId, name: `${assetId}.pdf`, mime: 'application/pdf', sizeBytes: 1, durationSeconds: null,
})

describe('taking picks back', () => {
  it('returns only those of the message that was taken back', () => {
    const { result } = renderHook(() => useChatAssetPicks())
    const send = (id: string) => {
      act(() => result.current.add([pick(id)]))
      act(() => result.current.markAttached(result.current.picks))
    }
    send('a')
    send('b')
    act(() => result.current.add([pick('c')]))
    act(() => result.current.takeBack(['a']))
    expect(result.current.picks.map(({ assetId }) => assetId)).toEqual(['c', 'a'])
    // The other message still has its own.
    act(() => result.current.takeBack(['b']))
    expect(result.current.picks.map(({ assetId }) => assetId)).toEqual(['c', 'a', 'b'])
  })

  it('puts them into the draft that is open now', () => {
    const { result, rerender } = renderHook(({ key }: { key?: string }) => useChatAssetPicks(key), {
      initialProps: {} as { key?: string },
    })
    act(() => result.current.add([pick('a')]))
    act(() => result.current.markAttached(result.current.picks))
    rerender({ key: 'card-1' })
    act(() => result.current.takeBack(['a'], 'card-1'))
    expect(result.current.picks.map(({ assetId }) => assetId)).toEqual(['a'])
  })
})
