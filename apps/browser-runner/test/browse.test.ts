import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { browse, loadChromium, type BrowseDependencies } from '../src/browse'
import { EgressPolicy, isPublicNetworkAddress } from '../src/egress-policy'

/**
 * Real Chromium against a local fixture site. The fixture hostname `fixture.example` resolves to
 * 127.0.0.1, which this test policy treats as "public" so the fixture can stand in for a website;
 * every other private range keeps its production verdict.
 */
let server: http.Server
let port = 0
let secretHits = 0

const ARTICLE = 'SARA browser runner fixture article. '.repeat(30)

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/secret') {
      secretHits += 1
      res.end('internal secret')
      return
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: `http://fixture.example:${port}/page` })
      res.end()
      return
    }
    if (req.url === '/to-private') {
      res.writeHead(302, { location: 'http://private.example/admin' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><head><title>Fixture Page</title></head><body>
      <nav>Navigation</nav>
      <main><h1>Fixture heading</h1><p>${ARTICLE}</p>
      <a href="https://example.org/next">Next page</a>
      <button>Subscribe</button></main>
      <img src="http://10.20.30.40/tracker.png">
      <script>fetch('http://localhost:${port}/secret').catch(() => {})</script>
    </body></html>`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const deps = (): BrowseDependencies => ({
  chromium: loadChromium(),
  chromiumSandbox: false,
  policy: new EgressPolicy({
    localAddresses: () => new Set(),
    isAllowedAddress: (address) => address === '127.0.0.1' || isPublicNetworkAddress(address),
    lookup: async (hostname) => {
      const table: Record<string, string> = {
        'fixture.example': '127.0.0.1',
        'private.example': '10.9.9.9',
        'example.org': '93.184.215.14',
      }
      const address = table[hostname]
      if (!address) throw new Error('ENOTFOUND')
      return [{ address, family: net.isIP(address) }]
    },
  }),
})

describe('browse (real Chromium, local fixture)', () => {
  it('extracts readable text, an accessibility snapshot, links and the redirect chain', async () => {
    secretHits = 0
    const result = await browse(
      {
        url: `http://fixture.example:${port}/redirect`,
        operation: 'extract',
        include_links: true,
        settle_ms: 300,
      },
      deps()
    )
    expect(result.status).toBe('ok')
    if (result.status !== 'ok') return
    expect(result.title).toBe('Fixture Page')
    expect(result.final_url).toBe(`http://fixture.example:${port}/page`)
    expect(result.redirect_chain).toEqual([`http://fixture.example:${port}/redirect`])
    expect(result.text).toContain('Fixture heading')
    expect(result.text).not.toContain('Navigation')
    expect(result.accessibility_snapshot).toContain('heading "Fixture heading"')
    expect(result.accessibility_snapshot).toContain('button "Subscribe"')
    expect(result.links).toContainEqual({ text: 'Next page', url: 'https://example.org/next' })
    // The page's own attempts to reach private addresses went through the proxy and were refused.
    expect(result.blocked_requests.map((event) => event.target)).toEqual(
      expect.arrayContaining([expect.stringContaining('10.20.30.40')])
    )
    expect(result.blocked_requests.some((event) => event.target.includes('localhost'))).toBe(true)
    expect(secretHits).toBe(0)
  })

  it('takes a full-page PNG screenshot and renders a PDF', async () => {
    const shot = await browse(
      { url: `http://fixture.example:${port}/page`, operation: 'screenshot', settle_ms: 0 },
      deps()
    )
    expect(shot.status).toBe('ok')
    if (shot.status === 'ok') {
      expect(Buffer.from(shot.screenshot_png_base64!, 'base64').subarray(1, 4).toString()).toBe(
        'PNG'
      )
    }
    const pdf = await browse(
      { url: `http://fixture.example:${port}/page`, operation: 'pdf', settle_ms: 0 },
      deps()
    )
    expect(pdf.status).toBe('ok')
    if (pdf.status === 'ok') {
      expect(Buffer.from(pdf.pdf_base64!, 'base64').subarray(0, 5).toString()).toBe('%PDF-')
    }
  })

  it('refuses a redirect into the private network', async () => {
    const result = await browse(
      { url: `http://fixture.example:${port}/to-private`, operation: 'render', settle_ms: 0 },
      deps()
    )
    expect(result).toMatchObject({ status: 'error', code: 'URL_BLOCKED' })
  })

  it('refuses loopback and metadata URLs under the production policy', async () => {
    const production: BrowseDependencies = {
      chromium: loadChromium(),
      chromiumSandbox: false,
      policy: new EgressPolicy(),
    }
    for (const url of [
      `http://127.0.0.1:${port}/secret`,
      'http://169.254.169.254/latest/meta-data/',
      `http://localhost:${port}/secret`,
      'http://[::1]:3001/health',
    ]) {
      const result = await browse({ url, operation: 'render' }, production)
      expect(result, url).toMatchObject({ status: 'error', code: 'URL_BLOCKED' })
    }
  })
})
