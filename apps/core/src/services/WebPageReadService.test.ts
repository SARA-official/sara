import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { WebPageReadService, type WebPageReadSuccess } from './WebPageReadService'
import { browserRunnerSupervisor } from './browser/BrowserRunnerSupervisor'

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }]

function makeService(fetchImpl: typeof fetch, browserRead?: any) {
  return new WebPageReadService({
    fetchImpl,
    dnsLookup: publicDns,
    browserRead,
    now: () => new Date('2026-04-26T12:00:00.000Z'),
    cursorSecret: async () => 'public-page-cursor-test-secret-material',
  })
}

const readContext = { tenantId: 'tenant-web', userId: 'user-web' }

describe('native page_read section selection through the shared pager', () => {
  const sectionHtml = `<html><head><title>RFC</title></head><body><p>15.5.5 Not Found</p><p>Contents only</p>
    <p>${'Earlier content '.repeat(15000)}</p><h2>15.5.5 Not Found</h2><p>Actual section body ${'A'.repeat(850)}</p>
    <h2>15.5.11 Gone</h2><p>The target resource is no longer available.</p></body></html>`

  it('reads the body heading beyond the old page prefix, exposes duplicate occurrences, and continues exactly', async () => {
    const fetchImpl = vi.fn(async () => new Response(sectionHtml, { headers: { 'content-type': 'text/html' } }))
    const browser = vi.fn()
    const service = makeService(fetchImpl as any, browser)
    const request = { url: 'https://example.com/rfc', section: '15.5.5', max_chars: 500, render_mode: 'never' as const }
    const first = await service.read(request, readContext) as WebPageReadSuccess
    expect(first.status).toBe('ok')
    expect(first.text).toMatch(/^15\.5\.5 Not Found\n+Actual section body/)
    expect(first.text).not.toContain('Contents only')
    expect(first.section).toMatchObject({ requested: '15.5.5', selected_occurrence: 2 })
    expect(first.section!.matches).toHaveLength(2)
    expect(first.coverage!.from_char).toBeGreaterThan(200000)
    expect(first.cursor).toEqual(expect.any(String))
    const second = await service.read({ ...request, cursor: first.cursor }, readContext) as WebPageReadSuccess
    expect(second.coverage!.from_char).toBe(first.coverage!.to_char + 1)
    expect(second.text).toContain('15.5.11 Gone')
    expect(second).not.toHaveProperty('cursor')
    expect(browser).not.toHaveBeenCalled()
  })

  it('supports the known URL fragment and explicit duplicate occurrence without silently choosing another', async () => {
    const fetchImpl = vi.fn(async () => new Response(sectionHtml, { headers: { 'content-type': 'text/html' } }))
    const service = makeService(fetchImpl as any)
    const fromFragment = await service.read({ url: 'https://example.com/rfc#section-15.5.5',
      max_chars: 500, render_mode: 'never' }, readContext) as WebPageReadSuccess
    expect(fromFragment.section?.selected_occurrence).toBe(2)
    expect(fromFragment.text).toContain('Actual section body')
    const firstOccurrence = await service.read({ url: 'https://example.com/rfc', section: 'Not Found',
      section_occurrence: 1, max_chars: 500, render_mode: 'never' }, readContext) as WebPageReadSuccess
    expect(firstOccurrence.section?.selected_occurrence).toBe(1)
    expect(firstOccurrence.text).toContain('Contents only')
  })

  it('rejects changed section, occurrence, actor or page size before fetching a continuation', async () => {
    const fetchImpl = vi.fn(async () => new Response(sectionHtml, { headers: { 'content-type': 'text/html' } }))
    const service = makeService(fetchImpl as any)
    const request = { url: 'https://example.com/rfc', section: '15.5.5', max_chars: 500, render_mode: 'never' as const }
    const first = await service.read(request, readContext) as WebPageReadSuccess
    for (const changed of [{ section: '15.5.11' }, { section_occurrence: 1 }, { section_occurrence: 2 }, { max_chars: 600 }]) {
      expect(await service.read({ ...request, ...changed, cursor: first.cursor }, readContext))
        .toMatchObject({ status: 'error', error_code: 'INVALID_CURSOR' })
    }
    expect(await service.read({ ...request, cursor: first.cursor }, { ...readContext, userId: 'another-user' }))
      .toMatchObject({ status: 'error', error_code: 'INVALID_CURSOR' })
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('reports missing sections and invalid occurrences explicitly, without a prefix or forced browser', async () => {
    const fetchImpl = vi.fn(async () => new Response(sectionHtml, { headers: { 'content-type': 'text/html' } }))
    const browser = vi.fn()
    const service = makeService(fetchImpl as any, browser)
    for (const selection of [{ section: '99' }, { section: '15.5.5', section_occurrence: 3 },
      { section_occurrence: 1 }, { section: '15.5.5', section_occurrence: 0 }]) {
      const result = await service.read({ url: 'https://example.com/rfc', render_mode: 'never', ...selection }, readContext)
      expect(result).toMatchObject({ status: 'error', error_code: 'SECTION_NOT_FOUND' })
      expect(result).not.toHaveProperty('text')
    }
    expect(await service.read({ url: 'https://example.com/rfc#section-99', render_mode: 'never' }, readContext))
      .toMatchObject({ status: 'error', error_code: 'SECTION_NOT_FOUND' })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(browser).not.toHaveBeenCalled()
  })

  it('preserves plaintext and default browser heading lines only for a requested section', async () => {
    const plain = `1 Introduction\nEarlier text\n2 Target\nSelected content ${'B'.repeat(600)}`
    const service = makeService(vi.fn(async () => new Response(plain, { headers: { 'content-type': 'text/plain' } })) as any)
    const text = await service.read({ url: 'https://example.com/plain', section: '2', max_chars: 500,
      render_mode: 'never' }, readContext) as WebPageReadSuccess
    expect(text.text).toMatch(/^2 Target\nSelected content/)
    const browse = vi.spyOn(browserRunnerSupervisor, 'browse').mockResolvedValue({
      status: 'ok', final_url: 'https://example.com/rendered', content_type: 'text/html', title: 'Rendered',
      text: plain, links: [], warnings: [], redirect_chain: [],
    } as never)
    try {
      const renderedService = makeService(vi.fn() as any)
      const rendered = await renderedService.read({ url: 'https://example.com/rendered', section: 'Target', max_chars: 500,
        render_mode: 'force' }, readContext) as WebPageReadSuccess
      expect(rendered.text).toMatch(/^2 Target\nSelected content/)
      expect(rendered.metadata.extraction_method).toBe('browser_text')
    } finally { browse.mockRestore() }
  })

  it('keeps the original selector-free binding tuple and arbitrary fragment semantics byte-identical', async () => {
    const fetchImpl = vi.fn(async () => new Response('X'.repeat(900), { headers: { 'content-type': 'text/plain' } }))
    const service = makeService(fetchImpl as any)
    const url = 'https://example.com/plain#external-anchor'
    const first = await service.read({ url, max_chars: 500, render_mode: 'never' }, readContext) as WebPageReadSuccess
    const cursor = JSON.parse(Buffer.from(first.cursor!.split('.')[0]!, 'base64url').toString('utf8'))
    const legacy = createHash('sha256').update(JSON.stringify([
      readContext.tenantId, readContext.userId, url, null, 500, false, 'never', 'public_page.text.v1',
    ])).digest('hex')
    expect(cursor.b).toBe(legacy)
    expect(first.text).toBe('X'.repeat(500))
    expect(first).not.toHaveProperty('section')
  })

  it('keeps browser-capture and native section cursor markers separate before either loader runs', async () => {
    const text = `1 Before\nIntroduction\n2 Target\n${'Z'.repeat(900)}`
    const fetchImpl = vi.fn(async () => new Response(text, { headers: { 'content-type': 'text/plain' } }))
    const service = makeService(fetchImpl as any)
    const request = { url: 'https://example.com/markers', section: '2', max_chars: 500, render_mode: 'never' as const }
    const native = await service.read(request, readContext) as WebPageReadSuccess
    const load = vi.fn(async () => ({ ...native, text, warnings: [], cursor: undefined }))
    const browserRequest = { url: request.url, section: '2', max_chars: 500 }
    const browser = await service.pageBrowserCapture(browserRequest, readContext, load)
    expect(browser.status).toBe('ok')
    expect(await service.pageBrowserCapture({ ...browserRequest, cursor: native.cursor }, readContext, load))
      .toMatchObject({ status: 'error', error_code: 'INVALID_CURSOR' })
    expect(await service.read({ ...request, cursor: browser.status === 'ok' ? browser.cursor : '' }, readContext))
      .toMatchObject({ status: 'error', error_code: 'INVALID_CURSOR' })
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(load).toHaveBeenCalledOnce()
  })
})

describe('WebPageReadService', () => {
  it('routes configured private Chat links to the workspace reader before DNS, HTTP or browser work', async () => {
    vi.stubEnv('PUBLIC_URL', 'https://demo.hosted-sara.example')
    const fetchImpl = vi.fn(), dnsLookup = vi.fn(), browserRead = vi.fn()
    const service = new WebPageReadService({ fetchImpl: fetchImpl as any, dnsLookup, browserRead })
    try {
      const result = await service.read({ url: 'https://demo.hosted-sara.example/chat?conversation=10000000-0000-4000-8000-000000000001' })
      expect(result).toMatchObject({ status: 'error', error_code: 'URL_BLOCKED',
        message: expect.stringContaining('workspace_read domain=chat') })
      expect(fetchImpl).not.toHaveBeenCalled()
      expect(dnsLookup).not.toHaveBeenCalled()
      expect(browserRead).not.toHaveBeenCalled()
    } finally { vi.unstubAllEnvs() }
  })

  it('does not fetch the installation itself, whatever its domain', async () => {
    vi.stubEnv('PUBLIC_URL', 'https://assistant.example.org')
    const fetchImpl = vi.fn()
    try {
      const result = await makeService(fetchImpl as any).read({ url: 'https://assistant.example.org/tasks' })
      expect(result).toMatchObject({ status: 'error', error_code: 'URL_BLOCKED' })
      expect(fetchImpl).not.toHaveBeenCalled()
    } finally { vi.unstubAllEnvs() }
  })

  it('blocks localhost before fetching', async () => {
    const fetchImpl = vi.fn()
    const service = makeService(fetchImpl as any)

    const result = await service.read({ url: 'http://127.0.0.1:3001/private' })

    expect(result).toMatchObject({
      status: 'error',
      error_code: 'URL_BLOCKED',
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('blocks IPv4-mapped IPv6 private addresses from DNS', async () => {
    const fetchImpl = vi.fn()
    const service = new WebPageReadService({
      fetchImpl: fetchImpl as any,
      dnsLookup: async () => [{ address: '::ffff:192.168.1.20', family: 6 }],
    })

    const result = await service.read({ url: 'https://example.com/private-network' })

    expect(result).toMatchObject({
      status: 'error',
      error_code: 'URL_BLOCKED',
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('extracts bounded text from normal HTML via fetch', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          '<html><head><title>Example Page</title><style>.x{}</style></head><body><main><h1>Hello</h1><p>This is useful public content.</p><a href="/more">More</a></main></body></html>',
          {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }
        )
    )
    const service = makeService(fetchImpl as any)

    const result = await service.read({
      url: 'https://example.com/page',
      render_mode: 'never',
      include_links: true,
    })

    expect(result.status).toBe('ok')
    expect((result as WebPageReadSuccess).title).toBe('Example Page')
    expect((result as WebPageReadSuccess).text).toContain('Hello')
    expect((result as WebPageReadSuccess).links).toEqual([
      { text: 'More', url: 'https://example.com/more' },
    ])
    expect((result as WebPageReadSuccess).metadata.extraction_method).toBe('http_html')
    expect(result).not.toHaveProperty('cursor')
  })

  it('decodes extracted HTML text once, including full named and numeric references', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          '<html><head><title>Fish &amp;amp; chips &copy;</title></head><body><p>Read &amp;amp; build &NotEqualTilde; &#x1F600;</p></body></html>',
          {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }
        )
    )
    const service = makeService(fetchImpl as any)

    const result = await service.read({
      url: 'https://example.com/entities',
      render_mode: 'never',
    })

    expect(result.status).toBe('ok')
    expect((result as WebPageReadSuccess).title).toBe('Fish &amp; chips ©')
    expect((result as WebPageReadSuccess).text).toContain('Read &amp; build ≂̸ 😀')
  })

  it('preserves entity-looking literals in text/plain responses', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response('This literal stays &amp; as written.', {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        })
    )
    const service = makeService(fetchImpl as any)

    const result = await service.read({
      url: 'https://example.com/plain-text',
      render_mode: 'never',
    })

    expect(result.status).toBe('ok')
    expect((result as WebPageReadSuccess).text).toBe('This literal stays &amp; as written.')
  })

  it('uses browser fallback in auto mode when fetch extraction is weak', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response('<html><head><title>App</title></head><body>Loading...</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
    )
    const browserRead = vi.fn(async () => ({
      status: 'ok',
      url: 'https://example.com/app',
      final_url: 'https://example.com/app',
      content_type: 'text/html',
      title: 'Rendered App',
      text: 'Rendered application content that was not available in the static HTML.',
      metadata: {
        fetched_at: '2026-04-26T12:00:00.000Z',
        content_length_bytes: 70,
        text_length_chars: 70,
        extraction_method: 'browser_text',
      },
      links: [],
      warnings: [],
    }))
    const service = makeService(fetchImpl as any, browserRead)

    const result = await service.read({
      url: 'https://example.com/app',
      render_mode: 'auto',
    })

    expect(browserRead).toHaveBeenCalledTimes(1)
    expect(result.status).toBe('ok')
    expect((result as WebPageReadSuccess).metadata.extraction_method).toBe('browser_text')
  })

  it('does not use browser fallback when render mode is never', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response('<html><body>Loading...</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
    )
    const browserRead = vi.fn()
    const service = makeService(fetchImpl as any, browserRead)

    const result = await service.read({
      url: 'https://example.com/app',
      render_mode: 'never',
    })

    expect(result.status).toBe('ok')
    expect(browserRead).not.toHaveBeenCalled()
    expect((result as WebPageReadSuccess).metadata.extraction_method).toBe('http_html')
  })

  it('blocks redirects to private addresses', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response('', {
          status: 302,
          headers: { location: 'http://127.0.0.1/private' },
        })
    )
    const service = makeService(fetchImpl as any)

    const result = await service.read({ url: 'https://example.com/redirect' })

    expect(result).toMatchObject({
      status: 'error',
      error_code: 'URL_BLOCKED',
    })
  })

  it('reads a bounded byte-sniffed raster image through a rechecked public redirect', async () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.example.com/logo.png' },
        })
      )
      .mockResolvedValueOnce(
        new Response(png, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      )
    const service = makeService(fetchImpl as any)

    const result = await service.readBinaryImage({ url: 'https://example.com/logo' }, readContext)

    expect(result).toMatchObject({
      status: 'ok',
      url: 'https://example.com/logo',
      final_url: 'https://cdn.example.com/logo.png',
      content_type: 'image/png',
      metadata: {
        content_length_bytes: png.length,
        caller: { tenant_id: readContext.tenantId, user_id: readContext.userId },
      },
    })
    expect(result.status === 'ok' && result.bytes.equals(Buffer.from(png))).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('blocks a binary image redirect to a private address before the redirected fetch', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1/private-logo.png' },
        })
    )
    const service = makeService(fetchImpl as any)

    const result = await service.readBinaryImage(
      { url: 'https://example.com/redirected-logo' },
      readContext
    )

    expect(result).toMatchObject({ status: 'error', error_code: 'URL_BLOCKED' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('rejects spoofed image headers, SVG, and responses above the caller byte limit', async () => {
    const serviceForSpoof = makeService(
      vi.fn(
        async () =>
          new Response('<html>not an image</html>', {
            headers: { 'content-type': 'image/png' },
          })
      ) as any
    )
    await expect(
      serviceForSpoof.readBinaryImage({ url: 'https://example.com/spoof' }, readContext)
    ).resolves.toMatchObject({ status: 'error', error_code: 'UNSUPPORTED_CONTENT' })

    const safeSvg = Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M2 2h20v20H2z" fill="#123456"/></svg>'
    )
    const serviceForSvg = makeService(
      vi.fn(
        async () =>
          new Response(safeSvg, {
            headers: { 'content-type': 'image/svg+xml; charset=utf-8' },
          })
      ) as any
    )
    const safeSvgResult = await serviceForSvg.readBinaryImage(
      { url: 'https://example.com/logo.svg' },
      readContext
    )
    expect(safeSvgResult).toMatchObject({ status: 'ok', content_type: 'image/svg+xml' })
    if (safeSvgResult.status === 'ok') expect(safeSvgResult.bytes).toEqual(safeSvg)

    const unsafeSvgs = [
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div/></foreignObject></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><set attributeName="href" to="https://evil.example/x"/></svg>',
      '<!DOCTYPE svg [<!ENTITY x SYSTEM "https://evil.example/x">]><svg>&x;</svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/logo.png"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:resource="http://www.w3.org/1999/xlink"><image resource:href="https://evil.example/logo.png"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="&#x68;ttps://evil.example/logo.png"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><path style="fill:url(\\68 ttps://evil.example/x)"/></svg>',
    ]
    for (const svg of unsafeSvgs) {
      const unsafeService = makeService(
        vi.fn(
          async () =>
            new Response(svg, {
              headers: { 'content-type': 'image/svg+xml' },
            })
        ) as any
      )
      await expect(
        unsafeService.readBinaryImage({ url: 'https://example.com/unsafe.svg' }, readContext)
      ).resolves.toMatchObject({ status: 'error', error_code: 'UNSUPPORTED_CONTENT' })
    }

    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const serviceForSize = makeService(
      vi.fn(
        async () =>
          new Response(png, {
            headers: { 'content-type': 'image/png' },
          })
      ) as any
    )
    await expect(
      serviceForSize.readBinaryImage(
        { url: 'https://example.com/too-large.png', max_bytes: 7 },
        readContext
      )
    ).resolves.toMatchObject({ status: 'error', error_code: 'RESPONSE_TOO_LARGE' })
  })

  it('requires tenant and user identity for binary image reads', async () => {
    const fetchImpl = vi.fn()
    const service = makeService(fetchImpl as any)

    const result = await service.readBinaryImage(
      { url: 'https://example.com/logo.png' },
      { tenantId: 'tenant-web', userId: '' }
    )

    expect(result).toMatchObject({ status: 'error', error_code: 'INVALID_CONTEXT' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('fails closed instead of buffering an image response without a streaming reader', async () => {
    const arrayBuffer = vi.fn(async () => Uint8Array.from([0x89, 0x50, 0x4e, 0x47]).buffer)
    const response = {
      status: 200,
      statusText: 'OK',
      ok: true,
      headers: new Headers({ 'content-type': 'image/png' }),
      body: {},
      arrayBuffer,
    } as unknown as Response
    const service = makeService(vi.fn(async () => response) as any)

    const result = await service.readBinaryImage(
      { url: 'https://example.com/non-streaming.png' },
      readContext
    )

    expect(result).toMatchObject({ status: 'error', error_code: 'FETCH_FAILED' })
    expect(arrayBuffer).not.toHaveBeenCalled()
  })

  it('keeps the native 30000-character page size when browser captures permit larger pages', async () => {
    const service = makeService(vi.fn(async () => new Response('X'.repeat(40_000),
      { headers: { 'content-type': 'text/plain' } })) as any)
    const result = await service.read({ url: 'https://example.com/native', max_chars: 200_000, render_mode: 'never' }, readContext)
    expect(result.status).toBe('ok')
    expect((result as WebPageReadSuccess).text).toHaveLength(30_000)
  })

  it('replays the exact next Unicode range through fetch and rejects changed bindings', async () => {
    const fullText = `${'A'.repeat(500)}🙂${'B'.repeat(398)}`
    const fetchImpl = vi.fn(
      async () => new Response(fullText, { headers: { 'content-type': 'text/plain' } })
    )
    const service = makeService(fetchImpl as any)
    const request = {
      url: 'https://example.com/long',
      max_chars: 500,
      render_mode: 'never' as const,
    }

    const first = (await service.read(request, readContext)) as WebPageReadSuccess
    expect(first.text).toBe('A'.repeat(500))
    expect(first.cursor).toEqual(expect.any(String))
    expect(first.warnings).toContain('text_truncated')

    const wrongBinding = await service.read(
      { ...request, max_chars: 600, cursor: first.cursor },
      readContext
    )
    expect(wrongBinding).toMatchObject({ status: 'error', error_code: 'INVALID_CURSOR' })
    const wrongCaller = await service.read(
      { ...request, cursor: first.cursor },
      { tenantId: 'another-tenant', userId: readContext.userId }
    )
    expect(wrongCaller).toMatchObject({ status: 'error', error_code: 'INVALID_CURSOR' })
    const lastCursorCharacter = first.cursor!.at(-1)
    const tamperedCursor = `${first.cursor!.slice(0, -1)}${lastCursorCharacter === 'A' ? 'B' : 'A'}`
    const tampered = await service.read({ ...request, cursor: tamperedCursor }, readContext)
    expect(tampered).toMatchObject({ status: 'error', error_code: 'INVALID_CURSOR' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    const second = (await service.read(
      { ...request, cursor: first.cursor },
      readContext
    )) as WebPageReadSuccess
    expect(second.text).toBe(`🙂${'B'.repeat(398)}`)
    expect(second).not.toHaveProperty('cursor')
    expect(second.warnings).toContain('text_continuation')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('rejects a fetch continuation when the extracted source generation changes', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('A'.repeat(900), { headers: { 'content-type': 'text/plain' } })
      )
      .mockResolvedValueOnce(
        new Response(`${'A'.repeat(899)}B`, { headers: { 'content-type': 'text/plain' } })
      )
    const service = makeService(fetchImpl as any)
    const request = {
      url: 'https://example.com/changing',
      max_chars: 500,
      render_mode: 'never' as const,
    }

    const first = (await service.read(request, readContext)) as WebPageReadSuccess
    const replay = await service.read({ ...request, cursor: first.cursor }, readContext)

    expect(replay).toMatchObject({ status: 'error', error_code: 'INVALID_CURSOR' })
  })

  it('replays and generation-binds browser-extracted ranges', async () => {
    let generation = `${'R'.repeat(500)}${'S'.repeat(300)}`
    const browserRead = vi.fn(async () => ({
      status: 'ok' as const,
      url: 'https://example.com/rendered',
      final_url: 'https://example.com/rendered',
      content_type: 'text/html',
      title: 'Rendered',
      text: generation,
      metadata: {
        fetched_at: '2026-04-26T12:00:00.000Z',
        content_length_bytes: Buffer.byteLength(generation),
        text_length_chars: Array.from(generation).length,
        extraction_method: 'browser_text' as const,
      },
      links: [],
      warnings: [],
    }))
    const service = makeService(vi.fn() as any, browserRead)
    const request = {
      url: 'https://example.com/rendered',
      max_chars: 500,
      render_mode: 'force' as const,
    }

    const first = (await service.read(request, readContext)) as WebPageReadSuccess
    const second = (await service.read(
      { ...request, cursor: first.cursor },
      readContext
    )) as WebPageReadSuccess
    expect(second.text).toBe('S'.repeat(300))
    expect(second).not.toHaveProperty('cursor')

    generation = `${'R'.repeat(500)}${'T'.repeat(300)}`
    const changed = await service.read({ ...request, cursor: first.cursor }, readContext)
    expect(changed).toMatchObject({ status: 'error', error_code: 'INVALID_CURSOR' })
  })

  it('keeps an upstream-truncated page visibly partial without fabricating a cursor', async () => {
    const browserRead = vi.fn(async () => ({
      status: 'ok' as const,
      url: 'https://example.com/inconsistent',
      final_url: 'https://example.com/inconsistent',
      content_type: 'text/html',
      title: 'Inconsistent source',
      text: 'P'.repeat(800),
      metadata: {
        fetched_at: '2026-04-26T12:00:00.000Z',
        content_length_bytes: 2_500_000,
        text_length_chars: 800,
        extraction_method: 'browser_text' as const,
      },
      links: [],
      warnings: ['text_truncated'],
    }))
    const service = makeService(vi.fn() as any, browserRead)

    const result = (await service.read(
      {
        url: 'https://example.com/inconsistent',
        max_chars: 500,
        render_mode: 'force',
      },
      readContext
    )) as WebPageReadSuccess

    expect(result.warnings).toContain('text_truncated')
    expect(result).not.toHaveProperty('cursor')
  })
})
