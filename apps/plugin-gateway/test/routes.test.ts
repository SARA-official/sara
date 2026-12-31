import { describe, expect, it } from 'vitest'

import { assetContentType, assetUrlBundleHash, classifyTarget } from '../src/routes'
import { BUNDLE_SHA, PUBLIC_ORIGIN } from './helpers'

const prefix = `/sha256/${BUNDLE_SHA}/`

describe('request target classification', () => {
  it('accepts content-addressed asset paths', () => {
    expect(classifyTarget(`${prefix}index.html`, 1024)).toEqual({
      kind: 'asset',
      bundleSha256: BUNDLE_SHA,
      assetPath: 'index.html',
    })
    expect(classifyTarget(`${prefix}assets/app-3f2a.js`, 1024)).toMatchObject({
      kind: 'asset',
      assetPath: 'assets/app-3f2a.js',
    })
  })

  it.each([
    `${prefix}../index.html`,
    `${prefix}assets/../../etc/passwd`,
    `${prefix}./index.html`,
    `/sha256/${BUNDLE_SHA}/..`,
    `${prefix}%2e%2e/index.html`,
    `${prefix}%2E%2E%2Findex.html`,
    `${prefix}assets%2fapp.js`,
    `${prefix}assets%5capp.js`,
    `${prefix}assets\\app.js`,
    `${prefix}index.html%00.js`,
    `${prefix}%252e%252e/index.html`,
    `${prefix}index.html?v=1`,
    `${prefix}index.html?session_token=abc`,
    `${prefix}index.html#x`,
    `${prefix}index.html;jsessionid=1`,
    `${prefix}assets//app.js`,
    `${prefix}.env`,
    `${prefix}assets/.hidden.js`,
    `${prefix}ind ex.html`,
    `${prefix}indéx.html`,
    '//evil.example/x',
    'http://plugins.sara.test/healthz',
    '*',
    '',
    `${prefix}${'a/'.repeat(20)}x.js`,
  ])('refuses %j as malformed', (target) => {
    expect(classifyTarget(target, 1024).kind).toBe('malformed')
  })

  it('refuses overlong targets with 414', () => {
    expect(classifyTarget(`${prefix}${'a'.repeat(2000)}.js`, 1024)).toEqual({
      kind: 'malformed',
      status: 414,
    })
  })

  it.each([
    '/',
    '/index.html',
    `/sha256/${BUNDLE_SHA.toUpperCase()}/index.html`,
    `/sha256/${BUNDLE_SHA.slice(1)}/index.html`,
    `/sha256/${BUNDLE_SHA}/`,
    `/sha256/${BUNDLE_SHA}`,
    '/v1/ui-sessions/bootstrap/',
    '/v1/ui-sessions',
    '/healthz/',
    '/sha512/abc/index.html',
  ])('treats %j as unknown (404)', (target) => {
    expect(classifyTarget(target, 1024).kind).toBe('not-found')
  })

  it('knows exactly the session, frame shell and health endpoints', () => {
    expect(classifyTarget('/v1/ui-sessions/bootstrap', 1024).kind).toBe('session')
    expect(classifyTarget('/v1/ui-frame', 1024)).toEqual({ kind: 'frame', file: 'html' })
    expect(classifyTarget('/v1/ui-frame.mjs', 1024)).toEqual({ kind: 'frame', file: 'script' })
    expect(classifyTarget('/v1/ui-frame/', 1024).kind).toBe('not-found')
    for (const path of ['/healthz', '/readyz', '/metrics']) {
      expect(classifyTarget(path, 1024)).toEqual({ kind: 'health', path })
    }
  })

  it('serves only allowlisted content types, decided by extension', () => {
    expect(assetContentType('index.html')).toBe('text/html; charset=utf-8')
    expect(assetContentType('a/b.mjs')).toBe('text/javascript; charset=utf-8')
    for (const path of [
      'backend.ts',
      'x.map',
      'x.wasm',
      'README',
      'dir.js/file',
      'x.HTML',
      'x.php',
    ]) {
      expect(assetContentType(path)).toBeNull()
    }
  })

  it('extracts the bundle hash from a session asset URL on the gateway origin only', () => {
    expect(
      assetUrlBundleHash(`${PUBLIC_ORIGIN}/sha256/${BUNDLE_SHA}/index.html`, PUBLIC_ORIGIN)
    ).toBe(BUNDLE_SHA)
    expect(
      assetUrlBundleHash(`https://other.test/sha256/${BUNDLE_SHA}/index.html`, PUBLIC_ORIGIN)
    ).toBeNull()
    expect(
      assetUrlBundleHash(`${PUBLIC_ORIGIN}/sha256/${BUNDLE_SHA}/index.html?x=1`, PUBLIC_ORIGIN)
    ).toBeNull()
    expect(assetUrlBundleHash('not a url', PUBLIC_ORIGIN)).toBeNull()
  })
})
