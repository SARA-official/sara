import { once } from 'node:events'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { createBoundedUploadStream, StreamedAssetLimitError } from './AssetService'

describe('createBoundedUploadStream', () => {
  it('streams an exact-boundary payload and computes authoritative facts', async () => {
    const meter = createBoundedUploadStream(5)
    const chunks: Buffer[] = []
    meter.stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    Readable.from([Buffer.from('ab'), Buffer.from('cde')]).pipe(meter.stream)
    await once(meter.stream, 'end')

    expect(Buffer.concat(chunks).toString()).toBe('abcde')
    expect(meter.observation()).toEqual({
      size_bytes: 5,
      checksum_sha256: '36bbe50ed96841d10443bcb670d6554f0a34b761be67ec9c4a8ad2c0c44ca42c',
    })
  })

  it('aborts as soon as the hard/effective stream ceiling is crossed', async () => {
    const meter = createBoundedUploadStream(4)
    const errorPromise = once(meter.stream, 'error')
    Readable.from([Buffer.from('abc'), Buffer.from('de')]).pipe(meter.stream)
    const [error] = await errorPromise

    expect(error).toBeInstanceOf(StreamedAssetLimitError)
    expect(error).toMatchObject({ code: 'UPLOAD_STREAM_LIMIT_EXCEEDED', limitBytes: 4 })
  })
})
