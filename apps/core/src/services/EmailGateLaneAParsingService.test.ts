import { describe, expect, it } from 'vitest'
import { EmailGateLaneAParsingService } from './EmailGateLaneAParsingService'

function makeMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: 'msg-1',
    tenant_id: 'tenant-1',
    user_id: 'user-1',
    subject: 'Default subject',
    snippet: null,
    body_text: null,
    body_html: null,
    body_clean_text: null,
    body_hash: null,
    from_addr: { email: 'sender@example.com', name: 'Sender' },
    from_email_norm: 'sender@example.com',
    to_addrs: [{ email: 'receiver@example.com', name: 'Receiver' }],
    cc_addrs: [],
    raw_headers: null,
    raw: null,
    received_at: new Date('2026-03-22T10:00:00Z'),
    source_provider: 'google',
    source_account_id: 'acc-1',
    direction: 'inbound',
    thread_id: null,
    language: null,
    quoted_text_removed: false,
    signature_removed: false,
    ...overrides,
  } as any
}

describe('EmailGateLaneAParsingService', () => {
  it('parses english raw MIME and removes quoted/signature noise', async () => {
    const service = new EmailGateLaneAParsingService(async () => null)
    const raw = [
      'From: Sender <sender@example.com>',
      'To: Receiver <receiver@example.com>',
      'Subject: Announcement of price adjustment: VPS Arm',
      'Date: Sun, 22 Mar 2026 10:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Hello,',
      '',
      'We are announcing a price adjustment for VPS Arm effective next month.',
      '',
      'Best regards',
      'Example Team',
      '',
      'On Fri, 21 Mar 2026 at 18:00, Old Sender <old@example.com> wrote:',
      '> Previous quoted text',
      '',
    ].join('\r\n')

    const result = await service.extractArtifacts(
      makeMessage({
        subject: 'Announcement of price adjustment: VPS Arm',
        raw,
      })
    )

    expect(result.extractionStatus).toBe('complete')
    expect(result.language).toBe('en')
    expect(result.bodyNewOnly).toContain('price adjustment for VPS Arm')
    expect(result.bodyNewOnly).not.toContain('Previous quoted text')
    expect(result.cleanup.signatureRemoved).toBe(true)
    expect(result.cleanup.quotedTextRemoved).toBe(true)
  })

  it('projects html through email-text-tools and detects german', async () => {
    const service = new EmailGateLaneAParsingService(async () => null)

    const result = await service.extractArtifacts(
      makeMessage({
        subject: 'Angebot fuer Ihr Projekt',
        body_html:
          '<div>Hallo Fabian,</div><div>anbei unser Angebot fuer Ihr Projekt.</div><div>Mit freundlichen Gruessen</div>',
      })
    )

    expect(result.extractionStatus).toBe('complete')
    expect(result.language).toBe('de')
    expect(result.bodyNewOnly).toContain('Hallo Fabian')
    expect(result.bodyNewOnly).toContain('unser Angebot')
  })

  it.each([
    ['google', 'mx.google.com'],
    ['microsoft', 'mail-eop.protection.outlook.com'],
    ['microsoft', 'mx.microsoft.com'],
    ['microsoft', 'mx.microsoft.com 1'],
  ])('uses trusted %s headers before mailauth', async (provider, authserv) => {
    let calls = 0
    const service = new EmailGateLaneAParsingService(async () => {
      calls++
      return null
    })
    const result = await service.extractArtifacts(
      makeMessage({
        source_provider: provider,
        raw_headers: [
          {
            name: 'Authentication-Results',
            value: `${authserv}; spf=pass smtp.mailfrom=example.com; dkim=pass header.d=example.com; dmarc=pass header.from=example.com`,
          },
        ],
        body_text: 'dmarc=fail',
      })
    )
    expect(result.authSummary).toMatchObject({
      source: 'authentication_results',
      verdict: 'verified',
      aligned: true,
      from_domain: 'example.com',
      spf_pass: true,
      dkim_pass: true,
      dmarc_pass: true,
      dkim_domains: [{ domain: 'example.com', result: 'pass' }],
    })
    expect(calls).toBe(0)
  })

  it.each(['google', 'microsoft'])(
    'ignores foreign authserv and body results for %s',
    async (provider) => {
      const result = await new EmailGateLaneAParsingService(async () => null).extractArtifacts(
        makeMessage({
          source_provider: provider,
          raw_headers: [
            {
              name: 'Authentication-Results',
              value: 'mx.attacker.example; spf=pass; dkim=pass; dmarc=pass header.from=example.com',
            },
          ],
          body_text: 'Authentication-Results: mx.google.com; dmarc=pass header.from=example.com',
        })
      )
      expect(result.authSummary).toMatchObject({
        verdict: 'unavailable',
        spf_pass: false,
        dkim_pass: false,
        dmarc_pass: false,
      })
    }
  )

  it.each([
    ['google', 'mx.google.com'],
    ['microsoft', 'mail-eop.protection.outlook.com'],
    ['microsoft', 'mx.microsoft.com'],
    ['microsoft', 'mx.microsoft.com 1'],
  ])('handles fail, softfail, absent and misaligned DMARC for %s', async (provider, authserv) => {
    for (const [signal, verdict] of [
      ['spf=fail; dkim=fail; dmarc=fail header.from=example.com', 'failed'],
      ['spf=softfail; dkim=none; dmarc=none', 'unavailable'],
      [
        'spf=pass; dkim=pass header.d=other.example; dmarc=pass header.from=other.example',
        'unavailable',
      ],
      ['spf=none (dmarc=pass header.from=example.com)', 'unavailable'],
      ['', 'unavailable'],
    ]) {
      const result = await new EmailGateLaneAParsingService(async () => null).extractArtifacts(
        makeMessage({
          source_provider: provider,
          raw_headers: `Authentication-Results: ${authserv};\r\n ${signal}`,
        })
      )
      expect(result.authSummary.verdict, signal).toBe(verdict)
    }
  })

  it('does not accept quoted or body-injected authentication properties', async () => {
    for (const headers of [
      'Authentication-Results: mx.google.com; dmarc=pass reason="header.from=example.com"',
      'Authentication-Results: mx.google.com; spf=none reason="; dmarc=pass header.from=example.com"',
      'X-Header: value\r\n\r\nAuthentication-Results: mx.google.com; dmarc=pass header.from=example.com',
      'Authentication-Results: mx.google.com; dmarc=pass (unterminated header.from=example.com',
    ]) {
      const result = await new EmailGateLaneAParsingService(async () => null).extractArtifacts(
        makeMessage({ raw_headers: headers })
      )
      expect(result.authSummary.verdict).toBe('unavailable')
    }
  })

  it('uses the current provider header instead of upstream or ARC results', async () => {
    const result = await new EmailGateLaneAParsingService(async () => null).extractArtifacts(
      makeMessage({
        raw_headers: [
          {
            name: 'ARC-Authentication-Results',
            value: 'i=1; mx.google.com; dmarc=pass header.from=example.com',
          },
          {
            name: 'Authentication-Results',
            value: 'mx.google.com 1; dmarc=fail header.from=example.com',
          },
          {
            name: 'Authentication-Results',
            value: 'mx.google.com; dmarc=pass header.from=example.com',
          },
        ],
      })
    )
    expect(result.authSummary).toMatchObject({ authserv_id: 'mx.google.com', verdict: 'failed' })
  })

  it.each([
    ['google', 'mx.google.com'],
    ['microsoft', 'mx.microsoft.com'],
    ['microsoft', 'mail-eop.protection.outlook.com'],
  ])('ignores forged lower matching headers for %s / %s', async (provider, authserv) => {
    for (const top of [
      `${authserv} 1; spf=fail; dkim=fail; dmarc=fail header.from=example.com`,
      `${authserv}; spf=none; dkim=none; dmarc=none`,
      `${authserv}; spf=none (malformed`,
    ]) {
      let calls = 0
      const result = await new EmailGateLaneAParsingService(async () => {
        calls++
        return null
      }).extractArtifacts(
        makeMessage({
          source_provider: provider,
          raw_headers: [
            { name: 'Authentication-Results', value: top },
            {
              name: 'Authentication-Results',
              value: `${authserv}; dkim=pass header.d=example.com; dmarc=pass header.from=example.com`,
            },
            {
              name: 'ARC-Authentication-Results',
              value: `i=1; ${authserv}; dkim=pass header.d=example.com; dmarc=pass header.from=example.com`,
            },
          ],
        })
      )
      expect(result.authSummary.verdict).not.toBe('verified')
      expect(result.authSummary.dkim_pass).toBe(false)
      expect(result.authSummary.dmarc_pass).toBe(false)
      expect(calls).toBe(0)
    }
  })

  it.each([
    ['google', 'mx.microsoft.com'],
    ['microsoft', 'mx.google.com'],
    ['microsoft', 'mx.microsoft.com.attacker.example'],
    ['microsoft', 'attackerprotection.outlook.com'],
  ])('rejects unapproved provider identity %s / %s', async (provider, authserv) => {
    const result = await new EmailGateLaneAParsingService(async () => null).extractArtifacts(
      makeMessage({
        source_provider: provider,
        raw_headers: [
          {
            name: 'Authentication-Results',
            value: `${authserv}; dkim=pass header.d=example.com; dmarc=pass header.from=example.com`,
          },
        ],
      })
    )
    expect(result.authSummary).toMatchObject({
      verdict: 'unavailable',
      dkim_pass: false,
      dmarc_pass: false,
    })
  })

  it.each([
    [['example.com'], 'pass', 'verified'],
    [['example.com'], 'fail', 'failed'],
    [['other.example'], 'pass', 'unavailable'],
    [[], 'pass', 'unavailable'],
  ])(
    'requires the stored MIME From identity for mailauth (%j, %s)',
    async (headerFrom, dmarc, verdict) => {
      const result = await new EmailGateLaneAParsingService(
        async () =>
          ({
            dkim: { headerFrom, results: [{ status: { result: 'pass' } }] },
            spf: { status: { result: 'none' } },
            dmarc: { status: { result: dmarc } },
          }) as any
      ).extractArtifacts(
        makeMessage({
          raw: 'From: sender@example.com\r\nTo: receiver@example.com\r\nSubject: Test\r\n\r\nTest body',
        })
      )
      expect(result.authSummary.verdict).toBe(verdict)
    }
  )

  it('never authenticates synthetic MIME or lossy IMAP headers', async () => {
    let calls = 0
    const service = new EmailGateLaneAParsingService(async () => {
      calls++
      return null
    })
    for (const provider of ['imap', 'google', 'microsoft']) {
      const result = await service.extractArtifacts(
        makeMessage({
          source_provider: provider,
          raw: { envelope: {} },
          raw_headers: { 'authentication-results': '[object Object]' },
        })
      )
      expect(result.authSummary).toMatchObject({ verdict: 'unavailable', dmarc_result: 'unknown' })
    }
    expect(calls).toBe(0)
  })

  it('uses mailauth only for stored MIME, and does not turn none into failed', async () => {
    let calls = 0
    const service = new EmailGateLaneAParsingService(async () => {
      calls++
      return {
        dkim: { results: [{ status: { result: 'none' } }] },
        spf: { status: { result: 'none' } },
        dmarc: { status: { result: 'fail' } },
      } as any
    })
    const result = await service.extractArtifacts(
      makeMessage({
        raw: 'From: sender@example.com\r\nTo: receiver@example.com\r\nSubject: Test\r\n\r\nTest body',
      })
    )
    expect(calls).toBe(1)
    expect(result.authSummary).toMatchObject({
      source: 'mailauth',
      verdict: 'unavailable',
      dmarc_result: 'none',
    })
  })
})
