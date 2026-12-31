/**
 * `templateZip` is the single place Core exposes its explicitly declared JSZip dependency. These
 * tests pin that identity and its read/write behavior so dependency changes cannot silently break
 * uploaded or generated .pptx packages.
 */
import { describe, expect, it } from 'vitest'
import JSZip from 'jszip'

import {
  TemplateZipUnavailableError,
  newTemplatePackage,
  openTemplatePackage,
  resetTemplateZipCache,
  templateZip,
} from './templateZip'

describe('templateZip — Core JSZip dependency', () => {
  it('uses the declared JSZip implementation', () => {
    expect(templateZip()).toBe(JSZip)
    expect(typeof templateZip().loadAsync).toBe('function')
    // The same instance comes back: the resolution happens once per process.
    expect(templateZip()).toBe(templateZip())
  })

  it('round-trips a tiny zip in memory', async () => {
    const written = newTemplatePackage()
      .file('a/hello.txt', 'grüezi')
      .file('b/nested.xml', '<x/>')
    const bytes = await written.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
    expect(Buffer.isBuffer(bytes)).toBe(true)
    // A zip always starts with its local-file-header signature; this is really a package.
    expect(bytes.subarray(0, 2).toString('latin1')).toBe('PK')

    const opened = await openTemplatePackage(bytes)
    expect(Object.keys(opened.files).filter((name) => !opened.files[name].dir).sort()).toEqual([
      'a/hello.txt',
      'b/nested.xml',
    ])
    expect(await opened.files['a/hello.txt'].async('string')).toBe('grüezi')
    expect(await opened.files['b/nested.xml'].async('string')).toBe('<x/>')
  })

  it('answers a named error for bytes that are not a package', async () => {
    resetTemplateZipCache()
    await expect(openTemplatePackage(Buffer.from('not a zip at all'))).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof TemplateZipUnavailableError &&
        /ZIP-Paket/.test((error as Error).message)
    )
    // A readable package is still readable afterwards: the failure did not poison the cache.
    expect(typeof templateZip().loadAsync).toBe('function')
  })
})
