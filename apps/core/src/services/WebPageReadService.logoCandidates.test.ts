import { describe, expect, it } from 'vitest'

import { extractLogoCandidates } from './WebPageReadService'

describe('extractLogoCandidates', () => {
  it('returns the images a page declares as its logo or icon, best first, as absolute URLs', () => {
    const html = `
      <html><head>
        <link rel="icon" href="/favicon.ico">
        <link rel="apple-touch-icon" href="/touch.png">
        <meta property="og:image" content="https://cdn.example.test/share.jpg">
        <link rel="stylesheet" href="/site.css">
      </head><body>
        <img src="/img/hero.jpg" alt="Hero">
        <img class="site-logo" src='/img/brand.svg' alt="Example">
        <img alt="Logo" src="data:image/png;base64,AAAA">
      </body></html>`

    expect(extractLogoCandidates(html, 'https://example.test/about')).toEqual([
      'https://example.test/img/brand.svg',
      'https://example.test/touch.png',
      'https://cdn.example.test/share.jpg',
      'https://example.test/favicon.ico',
    ])
  })
})
